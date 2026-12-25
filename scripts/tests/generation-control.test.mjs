/** A8：CR03 两生成入口控制面单一可信来源（--control 与 env 冲突拒、跨源拒、传至客户端/下载/消费/摘要）；
 *  CR05 EDC 去占位 runId（workId/'scoring' 不再兜底）、独立绑定真实输入摘要与版本（不照搬 DVP 假数据、无豁免）。 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveControlSource as resolveDvpControlSource } from '../lib/dvp-generation-round/args.mjs';
import { resolveControlSource as resolveEdcControlSource } from '../lib/edc-build-round/args.mjs';
import { reconcileFreezeReceipt, resolveAuthorizedRunFreezeBinding, runProject as runDvpProject } from '../lib/dvp-generation-round/project.mjs';
import { computeEdcInputDigest, reconcileEdcReceipt, runProject as runEdcProject } from '../lib/edc-build-round/project.mjs';
import { pickFormationRunId } from '../lib/edc-build-round/formation.mjs';
import { digestOf } from '../lib/dvp-observation/run-freeze.mjs';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const SHA = (c) => c.repeat(64);
const TOKEN = 'unit-fixture-synthetic-operator-token';

const withTempDir = async (fn) => {
  const dir = mkdtempSync(join(tmpdir(), 'generation-control-'));
  try {
    return await fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
};

async function withHttpServer(handler, fn) {
  const requests = [];
  const server = createServer((req, res) => {
    req.resume();
    requests.push({ method: req.method, url: req.url, headers: req.headers });
    handler(req, res);
  });
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    return await fn({ base, requests });
  } finally {
    await new Promise((done) => server.close(() => done()));
  }
}

function runNodeCli(scriptPath, args, env) {
  return new Promise((done) => {
    const child = spawn(process.execPath, [scriptPath, ...args], {
      cwd: REPO_ROOT,
      env: { ...process.env, ...env },
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += String(chunk); });
    child.stderr.on('data', (chunk) => { stderr += String(chunk); });
    child.on('close', (code) => done({ code, stdout, stderr }));
  });
}

function jsonReply(res, status, body) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json');
  res.end(JSON.stringify(body));
}

// ---------------------------------------------------------------------------
// CR03：控制面单一可信来源
// ---------------------------------------------------------------------------
test('A8/CR03 控制面来源解析：仅 --control 无 env 可用；CLI 与 env 冲突即 CONTROL_SOURCE_CONFLICT', () => {
  for (const resolveControl of [resolveDvpControlSource, resolveEdcControlSource]) {
    assert.equal(resolveControl({ control: 'http://ctl.example/api/', env: {} }), 'http://ctl.example/api');
    assert.equal(
      resolveControl({ control: ' http://ctl.example/api ', env: { DSH_CONTROL_BASE: 'http://ctl.example/api/' } }),
      'http://ctl.example/api',
    );
    assert.throws(
      () => resolveControl({ control: 'http://cli.example/api', env: { DSH_CONTROL_BASE: 'http://env.example/api' } }),
      (error) => error.code === 'CONTROL_SOURCE_CONFLICT',
    );
    // 模块级单测只给单一 env 源时按该源解析；两者皆无返回 null（调用方 fail-closed）。
    assert.equal(resolveControl({ control: undefined, env: { DSH_CONTROL_BASE: 'http://env.example/api/' } }), 'http://env.example/api');
    assert.equal(resolveControl({ control: '', env: {} }), null);
  }
});

function seedDvpProject(dir) {
  const projectDir = join(dir, 'P1');
  const workspaceDir = join(projectDir, 'workspace');
  for (const name of ['1-Protocal', '2-ALS', '3-CRF']) mkdirSync(join(workspaceDir, name), { recursive: true });
  const baselineDir = join(projectDir, 'baseline', '4-Data Validation Plan');
  mkdirSync(baselineDir, { recursive: true });
  writeFileSync(join(baselineDir, 'manual.xlsx'), 'baseline-bytes');
  mkdirSync(join(workspaceDir, '4-DVP'), { recursive: true });
  const generatedPath = join(workspaceDir, '4-DVP', 'P1_DVP_R4_TemplateMatched.xlsx');
  writeFileSync(generatedPath, 'generated-bytes');
  const generatedSha = createHash('sha256').update(readFileSync(generatedPath)).digest('hex');
  const resultDir = join(workspaceDir, '.platform', 'runs', 'run-lead-1');
  mkdirSync(resultDir, { recursive: true });
  // 无结构化 sha → 强制走控制面 artifacts 下载；验证下载与消费使用同一 --control 源。
  writeFileSync(join(resultDir, 'platform-result.json'), JSON.stringify({ summary: 'no-structured-sha' }));
  const inputFiles = [{ path: 'input.txt', sha256: 'e'.repeat(64) }];
  const paramsDigest = 'd'.repeat(64);
  const freezeConfig = {
    app: { version: '0.3.30', commit: 'test-commit', dirty: false },
    knowledge: { manifestDigest: 'f'.repeat(64) },
    roles: [],
    model: { modelId: 'test-model', policyVersion: 'v1' },
    input: { files: inputFiles, paramsDigest },
  };
  const freezeInputDigest = digestOf({ files: inputFiles, paramsDigest });
  return { projectDir, workspaceDir, generatedPath, generatedSha, freezeConfig, freezeInputDigest };
}

function dvpRunContext(workspaceDir, { orgId = 't1', projectId = 'proj-1', roundId = 'R4' } = {}) {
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

function dvpClient(leadRunId = 'run-lead-1', runContext = null) {
  const view = {
    scenarioId: 'dvp.produce',
    steps: [
      { stepId: 'lead', roleId: 'clinical.dm-programmer', state: 'DONE', runId: leadRunId },
      { stepId: 'review', roleId: 'clinical.qc', state: 'DONE', runId: 'run-qc' },
    ],
  };
  return {
    createWork: async () => ({ status: 201, json: { workId: 'work-1' }, text: '{}' }),
    startFormation: async () => ({ status: 201, json: view, text: '{}' }),
    getFormation: async () => ({ status: 200, json: view, text: '{}' }),
    getRun: async (runId) => (runContext
      ? { status: 200, json: runContext(runId), text: '{}' }
      : { status: 404, json: { error: 'RUN_NOT_FOUND' }, text: '{}' }),
  };
}

test('A8/CR03 DVP 仅 --control 无 DSH_CONTROL_BASE：下载+消费同源，摘要记录来源', async () => {
  await withTempDir(async (dir) => {
    const { projectDir, workspaceDir, generatedSha, freezeConfig, freezeInputDigest } = seedDvpProject(dir);
    await withHttpServer((req, res) => {
      const url = new URL(req.url, 'http://localhost');
      if (req.headers.authorization !== `Bearer ${TOKEN}`) return jsonReply(res, 401, { code: 'UNAUTHENTICATED' });
      if (req.method === 'GET' && url.pathname === '/api/runs/run-lead-1/artifacts') {
        return jsonReply(res, 200, { items: [{ name: 'P1_DVP_R4_TemplateMatched.xlsx', digest: `sha256:${generatedSha}` }] });
      }
      if (req.method === 'GET' && url.pathname === '/api/delivery/final-receipts/consume') {
        return jsonReply(res, 200, {
          receipt: {
            schemaVersion: 'final-receipt/v1',
            receiptId: 'receipt-dvp-a8',
            state: 'ACTIVE',
            terminalState: 'COMPLETE',
            receiptType: 'final',
            identity: { tenantId: 't1', projectId: 'proj-1', artifactId: 'art-1', revision: 1 },
            revision: 1,
            artifactId: 'art-1',
            parentReceiptId: 'audited-receipt-1',
            producerRunId: 'run-lead-1',
            formationId: 'formation-1',
            reviewAttemptId: 'review-1',
            eligibility: { state: 'ELIGIBLE' },
            digests: { input: freezeInputDigest },
            artifact: { path: '4-DVP/P1_DVP_R4_TemplateMatched.xlsx', sha256: generatedSha },
            consumer: { consumerRunId: 'run-consumer-1', purpose: 'scoring', authorized: true },
          },
          verdict: { authorized: true, consumerRunId: 'run-consumer-1' },
          verifiedArtifact: { artifactId: 'art-1', revision: 1, sha256: generatedSha },
        });
      }
      return jsonReply(res, 404, {});
    }, async ({ base, requests }) => {
      const captured = [];
      const summary = await runDvpProject({
        ctx: {
          root: dir,
          roundId: 'R4',
          timeoutMin: 1,
          pollIntervalMs: 1,
          client: dvpClient('run-lead-1', dvpRunContext(workspaceDir)),
          // 只给 ctx.control（入口 --control），不配置 DSH_CONTROL_BASE。
          env: { SCORING_RECEIPT_AUTHORITY: '1', DVP_RUN_FREEZE: '1' },
          control: `${base}/api`,
          consumerRuns: { P1: 'run-consumer-1' },
          token: TOKEN,
          freeze: freezeConfig,
          compareRound: async (input) => {
            captured.push(input);
            mkdirSync(input.outDir, { recursive: true });
            const excelPath = join(input.outDir, 'round-R4-full-diff.xlsx');
            writeFileSync(excelPath, 'full-diff-bytes');
            return { manifest: {}, metrics: { pagePlanCoverage: 1, overallRatio: 1, totals: { union: 2, matched: 2 } }, files: { excelPath } };
          },
          log: () => {},
        },
        project: { dir: 'P1', shortName: 'P1', projectId: 'proj-1', workspaceId: 'ws-1', projectDir },
      });
      assert.equal(summary.status, 'SUCCEEDED');
      assert.equal(summary.formalScoring, true);
      assert.equal(summary.controlBase, `${base}/api`);
      assert.equal(summary.freezeReceiptReconciled, true);
      assert.deepEqual(summary.freezeBinding, { tenantId: 't1', projectId: 'proj-1', runId: 'run-lead-1', roundId: 'R4' });
      assert.equal(existsSync(join(workspaceDir, '4-DVP', 'freeze', 'R4', `${summary.freezeDigest}.json`)), true);
      assert.equal(summary.expectedDigestSource, 'control-plane-verified-artifact');
      assert.equal(summary.shaVerdict.status, 'match');
      assert.equal(captured.length, 1);
      assert.equal(captured[0].runId, 'run-lead-1');
      const paths = requests.map((entry) => new URL(entry.url, 'http://localhost').pathname).sort();
      assert.deepEqual(paths, ['/api/delivery/final-receipts/consume', '/api/runs/run-lead-1/artifacts']);
      assert.ok(requests.every((entry) => entry.headers.authorization === `Bearer ${TOKEN}`));
      assert.equal(JSON.stringify(summary).includes(TOKEN), false);
    });
  });
});

test('A9 授权run冻结绑定：真实字段一致通过；错租户/缺run/缺orgId/错工作区拒绝不补default', async () => {
  await withTempDir(async (dir) => {
    const workspaceDir = join(dir, 'P1', 'workspace');
    const baseRun = (patch = {}) => ({
      run: {
        runId: 'run-lead-1',
        knowledge: { orgId: 't1' },
        workspace: { projectId: 'proj-1', executionDirectory: workspaceDir },
        roundId: 'R4',
        ...patch,
      },
    });
    const clientOf = (body) => ({ getRun: async () => ({ status: 200, json: body }) });
    const args = { leadRunId: 'run-lead-1', project: { projectId: 'proj-1' }, roundId: 'R4', workspaceDir };
    const binding = await resolveAuthorizedRunFreezeBinding({ ...args, client: clientOf(baseRun()) });
    assert.deepEqual(binding, { tenantId: 't1', projectId: 'proj-1', runId: 'run-lead-1', roundId: 'R4' });
    await assert.rejects(
      () => resolveAuthorizedRunFreezeBinding({ ...args, client: clientOf(baseRun()), expectedTenantId: 'tenant-expected' }),
      (error) => error.code === 'FREEZE_BINDING_MISMATCH' && /TENANT_MISMATCH/.test(error.message),
    );
    await assert.rejects(
      () => resolveAuthorizedRunFreezeBinding({ ...args, leadRunId: null, client: clientOf(baseRun()) }),
      (error) => error.code === 'FREEZE_BINDING_MISSING',
    );
    await assert.rejects(
      () => resolveAuthorizedRunFreezeBinding({
        ...args, client: { getRun: async () => ({ status: 404, json: {} }) },
      }),
      (error) => error.code === 'FREEZE_BINDING_MISSING',
    );
    await assert.rejects(
      () => resolveAuthorizedRunFreezeBinding({ ...args, client: clientOf(baseRun({ knowledge: {} })) }),
      (error) => error.code === 'FREEZE_BINDING_MISSING' && /knowledge\.orgId/.test(error.message),
    );
    await assert.rejects(
      () => resolveAuthorizedRunFreezeBinding({
        ...args,
        client: clientOf(baseRun({ workspace: { projectId: 'proj-1', executionDirectory: join(dir, 'other') } })),
      }),
      (error) => error.code === 'FREEZE_BINDING_MISMATCH' && /WORKSPACE_MISMATCH/.test(error.message),
    );
    // A11 反例：goal 含 roundId 但缺结构化 roundId 必须拒绝（禁 goal 解析）；自报 context.roundId 无效。
    await assert.rejects(
      () => resolveAuthorizedRunFreezeBinding({
        ...args,
        client: clientOf(baseRun({ roundId: undefined, goal: 'roundId=R4', context: { goal: 'roundId=R4' } })),
      }),
      (error) => error.code === 'FREEZE_BINDING_MISSING' && /roundId/.test(error.message),
    );
    await assert.rejects(
      () => resolveAuthorizedRunFreezeBinding({
        ...args,
        client: clientOf(baseRun({ roundId: 'R 4' })),
      }),
      (error) => error.code === 'FREEZE_BINDING_MISSING' && /roundId/.test(error.message),
    );
    await assert.rejects(
      () => resolveAuthorizedRunFreezeBinding({
        ...args,
        project: { projectId: 'proj-other' },
        client: clientOf(baseRun()),
      }),
      (error) => error.code === 'FREEZE_BINDING_MISMATCH' && /PROJECT_MISMATCH/.test(error.message),
    );
    await assert.rejects(
      () => resolveAuthorizedRunFreezeBinding({
        ...args,
        client: clientOf(baseRun({ roundId: 'R5' })),
      }),
      (error) => error.code === 'FREEZE_BINDING_MISMATCH' && /ROUND_MISMATCH/.test(error.message),
    );
    // 恶意 goal 不影响结构化 roundId 取值（正向由上方 binding 断言）。
    const withForgedGoal = await resolveAuthorizedRunFreezeBinding({
      ...args,
      client: clientOf(baseRun({ goal: 'roundId=EVIL', context: { goal: 'roundId=EVIL' } })),
    });
    assert.deepEqual(withForgedGoal, binding);
    const receipt = {
      identity: { tenantId: 't2', projectId: 'proj-1' },
      digests: { input: SHA('c') },
      artifact: { sha256: SHA('a') },
    };
    const verdict = reconcileFreezeReceipt({
      freezeDigest: SHA('1'), freezeInputDigest: SHA('c'), receipt, sealSha: SHA('a'), binding,
    });
    assert.equal(verdict.ok, false);
    assert.ok(verdict.reasons.includes('FREEZE_RECEIPT_TENANT_MISMATCH'));
  });
});

test('A9 冻结 CLI 同契约：显式绑定通过并写入；缺绑定退出2且不落盘', async () => {
  await withTempDir(async (dir) => {
    const sample = {
      binding: { tenantId: 'tenant-a', projectId: 'proj-1', runId: 'run-lead-1', roundId: 'R4' },
      app: { version: '0.3.43', commit: 'abc1234', dirty: false },
      knowledge: { manifestDigest: 'a'.repeat(64), manifestPath: 'knowledge/manifest.json' },
      roles: [{ roleId: 'clinical.dm-programmer', version: '2', guidance: '按模板写簿' }],
      model: { modelId: 'deepseek-v4', policyVersion: 'p1' },
      input: { files: [{ path: 'workspace/1-Protocal/protocol.docx', sha256: 'c'.repeat(64) }], paramsDigest: 'd'.repeat(64) },
      formation: { steps: [{ stepId: 'lead', roleId: 'clinical.dm-programmer', state: 'DONE', runId: 'run-lead-1', lastReason: '完成' }] },
      timeline: {
        runStartedAt: '2026-12-22T00:00:00Z',
        lastUsableAt: '2026-12-22T00:10:00Z',
        steps: [{ stepId: 'lead', startedAt: '2026-12-22T00:00:00Z', endedAt: '2026-12-22T00:10:00Z', terminal: 'DONE' }],
        workerTimeoutMin: 120,
        concurrency: 3,
        gateMode: 'observe',
        autoCuration: false,
      },
    };
    const inputPath = join(dir, 'freeze-input.json');
    const outDir = join(dir, '4-DVP', 'freeze', 'R4');
    writeFileSync(inputPath, JSON.stringify(sample));
    const ok = await runNodeCli(join(REPO_ROOT, 'scripts', 'dvp-freeze-run.mjs'), [
      '--freeze-run', '--input', inputPath, '--out', outDir,
    ], {});
    assert.equal(ok.code, 0, ok.stderr);
    const printed = JSON.parse(ok.stdout.trim().split('\n').pop());
    const written = JSON.parse(readFileSync(join(outDir, `${printed.digest}.json`), 'utf8'));
    assert.deepEqual(written.binding, sample.binding);
    const missingPath = join(dir, 'freeze-missing-binding.json');
    writeFileSync(missingPath, JSON.stringify({ ...sample, binding: undefined }));
    const missingOut = join(dir, 'out-missing');
    const bad = await runNodeCli(join(REPO_ROOT, 'scripts', 'dvp-freeze-run.mjs'), [
      '--freeze-run', '--input', missingPath, '--out', missingOut,
    ], {});
    assert.equal(bad.code, 2);
    assert.match(bad.stderr, /FREEZE_INCOMPLETE/);
    assert.equal(existsSync(missingOut), false);
  });
});

test('A8/CR03 CLI 与 env 冲突：DVP/EDC 两入口均退出 2、不请求任一控制面、不落摘要', async () => {
  await withTempDir(async (dir) => {
    writeFileSync(join(dir, 'registry.json'), JSON.stringify({ P1: { projectId: 'proj-1', shortName: 'P1' } }));
    writeFileSync(join(dir, 'token.txt'), 'unused');
    await withHttpServer((req, res) => jsonReply(res, 500, {}), async ({ base: cliBase, requests: cliRequests }) => {
      await withHttpServer((req, res) => jsonReply(res, 500, {}), async ({ base: envBase, requests: envRequests }) => {
        const env = {
          SCORING_RECEIPT_AUTHORITY: '1',
          DSH_CONTROL_BASE: `${envBase}/api`,
          TEST_OPERATOR_TOKEN: TOKEN,
        };
        const common = [
          '--registry', join(dir, 'registry.json'), '--projects', 'P1', '--timeout-min', '1',
          '--control', `${cliBase}/api`, '--token-env', 'TEST_OPERATOR_TOKEN',
        ];
        const dvp = await runNodeCli(join(REPO_ROOT, 'scripts', 'dvp-generation-round.mjs'), ['--round', 'R4', ...common], env);
        assert.equal(dvp.code, 2, `DVP 冲突应退出 2：${dvp.stdout}\n${dvp.stderr}`);
        assert.match(dvp.stderr, /CONTROL_SOURCE_CONFLICT/);
        assert.equal(dvp.stdout.includes(TOKEN), false);
        const edc = await runNodeCli(join(REPO_ROOT, 'scripts', 'edc-build-round.mjs'), [
          '--round', 'E1', '--knowledge', cliBase, ...common,
        ], env);
        assert.equal(edc.code, 2, `EDC 冲突应退出 2：${edc.stdout}\n${edc.stderr}`);
        assert.match(edc.stderr, /CONTROL_SOURCE_CONFLICT/);
        assert.equal(edc.stdout.includes(TOKEN), false);
        assert.equal(cliRequests.length, 0);
        assert.equal(envRequests.length, 0);
      });
    });
  });
});

// ---------------------------------------------------------------------------
// CR05：EDC 去占位 runId、独立真实输入摘要与版本对账、关态不评分
// ---------------------------------------------------------------------------
function seedEdcFormal(dir) {
  const projectDir = join(dir, 'P1');
  mkdirSync(join(projectDir, 'workspace', '1-Protocal'), { recursive: true });
  mkdirSync(join(projectDir, 'workspace', '3-CRF'), { recursive: true });
  mkdirSync(join(projectDir, 'workspace', '2-ALS'), { recursive: true });
  writeFileSync(join(projectDir, 'workspace', '1-Protocal', 'protocol.docx'), 'protocol');
  writeFileSync(join(projectDir, 'workspace', '3-CRF', 'crf.pdf'), 'crf');
  writeFileSync(join(projectDir, 'workspace', '2-ALS', 'manual.xls'), 'manual-als');
  const workspaceEdc = join(projectDir, 'workspace-edc');
  const draftDir = join(workspaceEdc, '4-EDC-BUILD', 'edc-build');
  mkdirSync(draftDir, { recursive: true });
  const draftPath = join(draftDir, 'E1-draft.xml');
  writeFileSync(draftPath, '<workbook/>');
  const draftSha = createHash('sha256').update(readFileSync(draftPath)).digest('hex');
  return { projectDir, workspaceEdc, draftPath, draftSha };
}

const edcDoneView = () => ({
  steps: [
    { stepId: 'lead', roleId: 'clinical.edc-builder', state: 'DONE', runId: 'run-lead-1' },
    { stepId: 'review', roleId: 'clinical.qc', state: 'DONE', runId: 'run-qc-1' },
  ],
});

function edcClient(view = edcDoneView()) {
  return {
    listProjectWorkspaces: async () => ({ status: 200, json: { items: [] } }),
    registerProjectWorkspace: async (projectId, body) => ({
      status: 201, json: { workspaceId: 'ws-1', name: body.name, directory: body.directory },
    }),
    createWork: async () => ({ status: 201, json: { workId: 'work-1' } }),
    startFormation: async () => ({ status: 201, json: { ok: true } }),
    getFormation: async () => ({ status: 200, json: view }),
  };
}

function edcReceiptBody({ draftSha, inputDigest }) {
  return {
    receipt: {
      schemaVersion: 'final-receipt/v1',
      receiptId: 'receipt-edc-a8',
      state: 'ACTIVE',
      terminalState: 'COMPLETE',
      receiptType: 'final',
      identity: { tenantId: 't1', projectId: 'proj-1', artifactId: 'art-1', revision: 1 },
      revision: 1,
      artifactId: 'art-1',
      parentReceiptId: 'audited-receipt-1',
      producerRunId: 'run-lead-1',
      formationId: 'formation-1',
      reviewAttemptId: 'review-1',
      eligibility: { state: 'ELIGIBLE' },
      digests: { input: inputDigest },
      artifact: { path: '4-EDC-BUILD/edc-build/E1-draft.xml', sha256: draftSha },
    },
    verdict: { authorized: true, consumerRunId: 'run-consumer-1' },
    verifiedArtifact: { artifactId: 'art-1', revision: 1, sha256: draftSha },
  };
}

function edcHandler({ workspaceEdc, draftSha, view = edcDoneView(), receiptPatch = (body) => body }) {
  return (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    if (req.method === 'GET' && /^\/api\/projects\/[^/]+\/workspaces$/.test(url.pathname)) return jsonReply(res, 200, { items: [] });
    if (req.method === 'POST' && /^\/api\/projects\/[^/]+\/workspaces$/.test(url.pathname)) return jsonReply(res, 201, { workspaceId: 'ws-1' });
    if (req.method === 'POST' && url.pathname === '/api/works') return jsonReply(res, 201, { workId: 'work-1' });
    if (req.method === 'POST' && url.pathname === '/api/works/work-1/formation') return jsonReply(res, 201, { ok: true });
    if (req.method === 'GET' && url.pathname === '/api/works/work-1/formation') return jsonReply(res, 200, view);
    if (req.method === 'GET' && url.pathname === '/api/delivery/final-receipts/consume') {
      const inputDigest = computeEdcInputDigest({
        workspaceEdc, appVersion: '0.3.30', roundId: 'E1',
      });
      const body = edcReceiptBody({ draftSha, inputDigest });
      return jsonReply(res, 200, receiptPatch(body, { inputDigest }));
    }
    return jsonReply(res, 404, {});
  };
}

test('A8/CR05 EDC 真实输入摘要独立绑定：文件或版本变化摘要变化，缺版本拒绝', async () => {
  await withTempDir(async (dir) => {
    const workspaceEdc = join(dir, 'workspace-edc');
    mkdirSync(join(workspaceEdc, '1-Protocal'), { recursive: true });
    mkdirSync(join(workspaceEdc, '3-CRF'), { recursive: true });
    writeFileSync(join(workspaceEdc, '1-Protocal', 'protocol.docx'), 'protocol');
    writeFileSync(join(workspaceEdc, '3-CRF', 'crf.pdf'), 'crf');
    const first = computeEdcInputDigest({ workspaceEdc, appVersion: '0.3.30', roundId: 'E1' });
    assert.equal(first, computeEdcInputDigest({ workspaceEdc, appVersion: '0.3.30', roundId: 'E1' }));
    assert.match(first, /^[a-f0-9]{64}$/);
    const otherVersion = computeEdcInputDigest({ workspaceEdc, appVersion: '0.3.31', roundId: 'E1' });
    assert.notEqual(first, otherVersion);
    writeFileSync(join(workspaceEdc, '3-CRF', 'crf.pdf'), 'crf-changed');
    const changed = computeEdcInputDigest({ workspaceEdc, appVersion: '0.3.30', roundId: 'E1' });
    assert.notEqual(first, changed);
    assert.throws(
      () => computeEdcInputDigest({ workspaceEdc, appVersion: '', roundId: 'E1' }),
      (error) => error.code === 'APP_VERSION_MISSING',
    );
  });
});

test('A8/CR05 EDC 独立输入/版本对账纯函数：一致通过；错/缺摘要、缺封存、版本/项目不一致拒绝', () => {
  const inputDigest = SHA('1');
  const seal = SHA('a');
  const receipt = {
    revision: 1,
    artifactId: 'art-1',
    identity: { projectId: 'proj-1', artifactId: 'art-1', revision: 1 },
    artifact: { sha256: seal },
    digests: { input: inputDigest },
  };
  assert.deepEqual(reconcileEdcReceipt({ inputDigest, receipt, sealSha: seal, projectId: 'proj-1' }), { ok: true, reasons: [] });
  assert.ok(reconcileEdcReceipt({
    inputDigest, receipt: { ...receipt, digests: { input: SHA('2') } }, sealSha: seal, projectId: 'proj-1',
  }).reasons.includes('INPUT_RECEIPT_DIGEST_MISMATCH'));
  assert.ok(reconcileEdcReceipt({
    inputDigest, receipt: { ...receipt, digests: {} }, sealSha: seal, projectId: 'proj-1',
  }).reasons.includes('RECEIPT_INPUT_DIGEST_MISSING'));
  assert.ok(reconcileEdcReceipt({
    inputDigest, receipt, sealSha: SHA('b'), projectId: 'proj-1',
  }).reasons.includes('QC_SEAL_RECEIPT_DIGEST_MISMATCH'));
  assert.ok(reconcileEdcReceipt({ inputDigest, receipt, sealSha: null, projectId: 'proj-1' }).reasons.includes('QC_SEAL_MISSING'));
  assert.ok(reconcileEdcReceipt({
    inputDigest, receipt: { ...receipt, revision: 2 }, sealSha: seal, projectId: 'proj-1',
  }).reasons.includes('REVISION_MISMATCH'));
  assert.ok(reconcileEdcReceipt({ inputDigest, receipt, sealSha: seal, projectId: 'proj-2' }).reasons.includes('IDENTITY_PROJECT_MISMATCH'));
  assert.ok(reconcileEdcReceipt({ inputDigest: null, receipt, sealSha: seal, projectId: 'proj-1' }).reasons.includes('INPUT_DIGEST_MISSING'));
});

test('A8/CR05 pickFormationRunId 去占位：缺失/空白/scoring/workId 兜底一律 null', () => {
  assert.equal(pickFormationRunId({ steps: [{ stepId: 'lead', runId: 'run-lead-1' }] }), 'run-lead-1');
  assert.equal(pickFormationRunId({ steps: [{ stepId: 'lead', runId: null }, { stepId: 'review', runId: 'run-qc' }] }), null);
  assert.equal(pickFormationRunId({ steps: [{ stepId: 'lead', runId: 'scoring' }] }), null);
  assert.equal(pickFormationRunId({ steps: [{ stepId: 'lead', runId: '  ' }] }), null);
  assert.equal(pickFormationRunId({ steps: [] }), null);
  assert.equal(pickFormationRunId({ steps: [{ stepId: 'lead', runId: null }] }, 'work-1'), null);
});

test('A8/CR05 EDC 正式链缺真实 runId：不取 workId/其他步骤、不请求控制面、不评分', async () => {
  await withTempDir(async (dir) => {
    const { projectDir, workspaceEdc } = seedEdcFormal(dir);
    const view = {
      steps: [
        { stepId: 'lead', roleId: 'clinical.edc-builder', state: 'DONE', runId: null },
        { stepId: 'review', roleId: 'clinical.qc', state: 'DONE', runId: 'run-qc-1' },
      ],
    };
    let fetchCalls = 0;
    let importerCalls = 0;
    const summary = await runEdcProject({
      ctx: {
        root: dir,
        roundId: 'E1',
        timeoutMin: 1,
        pollIntervalMs: 1,
        client: edcClient(view),
        env: { SCORING_RECEIPT_AUTHORITY: '1' },
        control: 'http://ctl.example/api',
        consumerRuns: { P1: 'run-consumer-1' },
        token: TOKEN,
        fetchImpl: async () => { fetchCalls += 1; throw new Error('缺真实 runId 不得请求控制面'); },
        importer: async () => { importerCalls += 1; throw new Error('缺真实 runId 不得评分'); },
        log: () => {},
      },
      project: { dir: 'P1', shortName: 'P1', projectId: 'proj-1', workspaceId: 'ws-1', projectDir },
    });
    assert.equal(fetchCalls, 0);
    assert.equal(importerCalls, 0);
    assert.equal(summary.runId, null);
    assert.equal(summary.formalScoring, false);
    assert.ok(summary.failureCodes.includes('RUN_ID_INVALID'));
    assert.ok(summary.failureCodes.includes('FORMAL_STATE_NOT_COMPLETE'));
    assert.equal(summary.terminalState, 'MISSING_DIGEST');
    assert.equal(summary.status, 'PARTIAL');
    assert.equal(summary.draft.produced, true);
    assert.equal(summary.alsDiff.metrics, null);
    const comparisonDir = join(workspaceEdc, '4-EDC-BUILD', 'comparison', 'E1');
    assert.deepEqual(readdirSync(comparisonDir).filter((name) => !name.endsWith('.json')), []);
  });
});

test('A8/CR05 EDC 错输入摘要：独立对账拒绝（STALE_ARTIFACT），不进入正式评分/不写正式产物', async () => {
  await withTempDir(async (dir) => {
    const { projectDir, workspaceEdc, draftSha } = seedEdcFormal(dir);
    await withHttpServer(edcHandler({
      workspaceEdc,
      draftSha,
      receiptPatch: (body) => {
        // 故意替换成错误摘要（与真实磁盘输入不一致），验证无豁免。
        body.receipt.digests = { input: SHA('9') };
        return body;
      },
    }), async ({ base, requests }) => {
      let importerCalls = 0;
      const summary = await runEdcProject({
        ctx: {
          root: dir,
          roundId: 'E1',
          timeoutMin: 1,
          pollIntervalMs: 1,
          client: edcClient(),
          env: { SCORING_RECEIPT_AUTHORITY: '1' },
          control: `${base}/api`,
          consumerRuns: { P1: 'run-consumer-1' },
          token: TOKEN,
          importer: async () => { importerCalls += 1; throw new Error('错摘要不得评分'); },
          log: () => {},
        },
        project: { dir: 'P1', shortName: 'P1', projectId: 'proj-1', workspaceId: 'ws-1', projectDir },
      });
      assert.equal(importerCalls, 0);
      assert.equal(summary.formalScoring, false);
      assert.equal(summary.inputReceiptReconciled, false);
      assert.ok(summary.failureCodes.includes('INPUT_RECEIPT_MISMATCH'));
      assert.ok(summary.failureCodes.includes('FORMAL_STATE_NOT_COMPLETE'));
      assert.equal(summary.terminalState, 'STALE_ARTIFACT');
      assert.equal(summary.status, 'PARTIAL');
      assert.equal(summary.draft.produced, true);
      assert.equal(summary.alsDiff.metrics, null);
      assert.equal(summary.diffTotal, null);
      assert.equal(summary.controlBase, `${base}/api`);
      assert.ok(requests.some((entry) => entry.url.startsWith('/api/delivery/final-receipts/consume')));
      const comparisonDir = join(workspaceEdc, '4-EDC-BUILD', 'comparison', 'E1');
      assert.deepEqual(readdirSync(comparisonDir).filter((name) => !name.endsWith('.json')), []);
    });
  });
});

test('A8/CR05 EDC 缺 digests.input：缺证不放行（MISSING_DIGEST），不评分', async () => {
  await withTempDir(async (dir) => {
    const { projectDir, workspaceEdc, draftSha } = seedEdcFormal(dir);
    await withHttpServer(edcHandler({
      workspaceEdc,
      draftSha,
      receiptPatch: (body) => {
        body.receipt.digests = {};
        return body;
      },
    }), async ({ base }) => {
      let importerCalls = 0;
      const summary = await runEdcProject({
        ctx: {
          root: dir,
          roundId: 'E1',
          timeoutMin: 1,
          pollIntervalMs: 1,
          client: edcClient(),
          env: { SCORING_RECEIPT_AUTHORITY: '1' },
          control: `${base}/api`,
          consumerRuns: { P1: 'run-consumer-1' },
          token: TOKEN,
          importer: async () => { importerCalls += 1; throw new Error('缺输入摘要不得评分'); },
          log: () => {},
        },
        project: { dir: 'P1', shortName: 'P1', projectId: 'proj-1', workspaceId: 'ws-1', projectDir },
      });
      assert.equal(importerCalls, 0);
      assert.equal(summary.formalScoring, false);
      assert.equal(summary.inputReceiptReconciled, false);
      assert.ok(summary.failureCodes.includes('INPUT_RECEIPT_MISMATCH'));
      assert.equal(summary.terminalState, 'MISSING_DIGEST');
    });
  });
});

test('A8/CR05 EDC 关态不评分：SCORING_RECEIPT_AUTHORITY 未开仅诊断，无消费/无评分', async () => {
  await withTempDir(async (dir) => {
    const { projectDir, workspaceEdc } = seedEdcFormal(dir);
    let fetchCalls = 0;
    let importerCalls = 0;
    const summary = await runEdcProject({
      ctx: {
        root: dir,
        roundId: 'E1',
        timeoutMin: 1,
        pollIntervalMs: 1,
        client: edcClient(),
        env: {},
        control: 'http://ctl.example/api',
        consumerRuns: { P1: 'run-consumer-1' },
        token: TOKEN,
        fetchImpl: async () => { fetchCalls += 1; throw new Error('关态不得请求控制面'); },
        importer: async () => { importerCalls += 1; throw new Error('关态不得评分'); },
        log: () => {},
      },
      project: { dir: 'P1', shortName: 'P1', projectId: 'proj-1', workspaceId: 'ws-1', projectDir },
    });
    assert.equal(fetchCalls, 0);
    assert.equal(importerCalls, 0);
    assert.equal(summary.formalScoring, false);
    assert.equal(summary.terminalState, null);
    assert.ok(summary.failureCodes.includes('SCORING_RECEIPT_AUTHORITY_DISABLED'));
    assert.equal(summary.alsDiff.metrics, null);
    assert.equal(summary.controlBase, 'http://ctl.example/api');
    assert.match(summary.inputDigest, /^[a-f0-9]{64}$/);
    assert.equal(summary.status, 'PARTIAL');
    const comparisonDir = join(workspaceEdc, '4-EDC-BUILD', 'comparison', 'E1');
    assert.deepEqual(readdirSync(comparisonDir).filter((name) => !name.endsWith('.json')), []);
  });
});

test('A8/CR03 EDC CLI 仅 --control 无 DSH_CONTROL_BASE：工作区/建工作/消费全部走 --control 并记录摘要来源', async () => {
  await withTempDir(async (dir) => {
    const { projectDir, workspaceEdc, draftSha } = seedEdcFormal(dir);
    writeFileSync(join(dir, 'registry.json'), JSON.stringify({ P1: { projectId: 'proj-1', shortName: 'P1' } }));
    await withHttpServer(edcHandler({ workspaceEdc, draftSha }), async ({ base, requests }) => {
      const env = {
        SCORING_RECEIPT_AUTHORITY: '1',
        DSH_CONTROL_BASE: '',
        TEST_OPERATOR_TOKEN: TOKEN,
      };
      const result = await runNodeCli(join(REPO_ROOT, 'scripts', 'edc-build-round.mjs'), [
        '--registry', join(dir, 'registry.json'), '--round', 'E1', '--projects', 'P1',
        '--control', `${base}/api`, '--knowledge', base, '--timeout-min', '1',
        '--token-env', 'TEST_OPERATOR_TOKEN', '--consumer-runs', 'P1=run-consumer-1',
      ], env);
      assert.notEqual(result.code, 2, `不得因来源/参数失败：${result.stdout}\n${result.stderr}`);
      assert.equal(result.stdout.includes(TOKEN), false);
      assert.equal(result.stderr.includes(TOKEN), false);
      const summaryPath = join(workspaceEdc, '4-EDC-BUILD', 'comparison', 'E1', 'build-round-summary.json');
      assert.equal(existsSync(summaryPath), true, `应产出摘要：${result.stdout}\n${result.stderr}`);
      const summary = JSON.parse(readFileSync(summaryPath, 'utf8'));
      assert.equal(summary.controlBase, `${base}/api`);
      assert.equal(summary.formalScoring, true, `formalScoring=false failureCodes=${summary.failureCodes.join(',')} reason=${summary.failureReason}`);
      assert.equal(summary.terminalState, 'COMPLETE');
      assert.equal(summary.inputReceiptReconciled, true);
      assert.equal(summary.runId, 'run-lead-1');
      assert.equal(summary.expectedDigestSource, 'control-plane-verified-artifact');
      assert.ok(summary.failureCodes.includes('SCORING_RECEIPT_AUTHORITY_DISABLED') === false);
      const paths = requests.map((entry) => new URL(entry.url, 'http://localhost').pathname);
      assert.equal(paths.filter((path) => path === '/api/delivery/final-receipts/consume').length, 1);
      assert.ok(paths.every((path) => path.startsWith('/api/')));
    });
  });
});

test('AP9C：DVP 首次登记审定R3/流水5/父ID/sha；已有登记显式传R双核；错父/错sha/旧登记拒绝', async () => {
  await withTempDir(async (dir) => {
    const { projectDir, workspaceDir, generatedSha, freezeConfig, freezeInputDigest } = seedDvpProject(dir);
    const receiptBody = {
      receipt: {
        schemaVersion: 'final-receipt/v1', receiptId: 'receipt-dvp-r3', state: 'ACTIVE',
        terminalState: 'COMPLETE', receiptType: 'final',
        identity: { tenantId: 't1', projectId: 'proj-1', artifactId: 'art-1', revision: 5 },
        revision: 5, artifactId: 'art-1', parentReceiptId: 'audited-1',
        producerRunId: 'run-lead-1', formationId: 'formation-1', reviewAttemptId: 'review-1',
        eligibility: { state: 'ELIGIBLE' }, digests: { input: freezeInputDigest },
        artifact: { path: '4-DVP/P1_DVP_R4_TemplateMatched.xlsx', sha256: generatedSha },
        consumer: { consumerRunId: 'run-consumer-1', purpose: 'scoring', authorized: true },
      },
      verdict: { authorized: true, consumerRunId: 'run-consumer-1' },
      verifiedArtifact: { artifactId: 'art-1', revision: 3, sha256: generatedSha },
    };
    await withHttpServer((req, res) => {
      const url = new URL(req.url, 'http://localhost');
      if (req.method === 'GET' && url.pathname === '/api/runs/run-lead-1/artifacts') {
        return jsonReply(res, 200, { items: [{ name: 'P1_DVP_R4_TemplateMatched.xlsx', digest: `sha256:${generatedSha}` }] });
      }
      if (req.method === 'GET' && url.pathname === '/api/delivery/final-receipts/consume') return jsonReply(res, 200, receiptBody);
      return jsonReply(res, 404, {});
    }, async ({ base, requests }) => {
      const runOnce = () => runDvpProject({
        ctx: {
          root: dir, roundId: 'R4', timeoutMin: 1, pollIntervalMs: 1,
          client: dvpClient('run-lead-1', dvpRunContext(workspaceDir)),
          env: { SCORING_RECEIPT_AUTHORITY: '1', DVP_RUN_FREEZE: '1' },
          control: `${base}/api`, consumerRuns: { P1: 'run-consumer-1' }, token: TOKEN, freeze: freezeConfig,
          compareRound: async (input) => {
            mkdirSync(input.outDir, { recursive: true });
            const excelPath = join(input.outDir, 'round-R4-full-diff.xlsx');
            writeFileSync(excelPath, 'full-diff-bytes');
            return { manifest: {}, metrics: { pagePlanCoverage: 1, overallRatio: 1, totals: { union: 2, matched: 2 } }, files: { excelPath } };
          },
          log: () => {},
        },
        project: { dir: 'P1', shortName: 'P1', projectId: 'proj-1', workspaceId: 'ws-1', projectDir },
      });
      const summaryPath = join(dir, '.runtime', 'train-20261218', 'SUMMARY', 'generation-round-R4-summary.json');
      const writeRegistration = (identity) => {
        mkdirSync(dirname(summaryPath), { recursive: true });
        writeFileSync(summaryPath, JSON.stringify({ projects: [{ project: 'P1', shortName: 'P1', authoritativeIdentity: identity }] }));
      };
      // 1) 首次无登记：以服务端 verifiedArtifact 审定版为准登记 R=3、流水=5、父ID、sha。
      const first = await runOnce();
      assert.equal(first.formalScoring, true, `failureCodes=${first.failureCodes.join(',')} reason=${first.failureReason}`);
      assert.equal(first.revision, 3);
      assert.equal(first.auditedRevision, 3);
      assert.equal(first.serialRevision, 5);
      assert.deepEqual(first.authoritativeIdentity, {
        tenantId: 't1', artifactId: 'art-1', revision: 3, auditedRevision: 3, serialRevision: 5,
        parentReceiptId: 'audited-1', sha256: generatedSha, receiptId: 'receipt-dvp-r3',
      });
      const consumeUrls = (from = 0) => requests.slice(from)
        .map((entry) => new URL(entry.url, 'http://localhost'))
        .filter((url) => url.pathname === '/api/delivery/final-receipts/consume');
      const firstConsume = consumeUrls()[0];
      assert.equal(firstConsume.searchParams.has('revision'), false, '首次无登记不应自报预期 R');
      // 2) 已有登记：显式传审定 R=3 双核，匹配通过。
      writeRegistration(first.authoritativeIdentity);
      const beforeReplay = requests.length;
      const replay = await runOnce();
      assert.equal(replay.formalScoring, true);
      const replayConsume = consumeUrls(beforeReplay)[0];
      assert.equal(replayConsume.searchParams.get('revision'), '3');
      // 3) 错父 → 冲突拒绝。
      writeRegistration({ ...first.authoritativeIdentity, parentReceiptId: 'audited-other' });
      const badParent = await runOnce();
      assert.equal(badParent.formalScoring, false);
      assert.ok(badParent.failureCodes.includes('IDENTITY_SOURCE_CONFLICT'));
      // 4) 错 sha → 冲突拒绝。
      writeRegistration({ ...first.authoritativeIdentity, sha256: SHA('b') });
      const badSha = await runOnce();
      assert.equal(badSha.formalScoring, false);
      assert.ok(badSha.failureCodes.includes('IDENTITY_SOURCE_CONFLICT'));
      // 5) 旧登记 → 拒绝且不发起消费（不造 ctx）。
      writeRegistration({ tenantId: 't1', artifactId: 'art-1', revision: 5, receiptId: 'receipt-dvp-r3' });
      const beforeLegacy = requests.length;
      const legacy = await runOnce();
      assert.equal(legacy.formalScoring, false);
      assert.ok(legacy.failureCodes.includes('IDENTITY_SOURCE_LEGACY'));
      assert.equal(consumeUrls(beforeLegacy).length, 0, '旧登记不得发起正式消费');
    });
  });
});

test('AP9C：EDC 首次登记审定R3/流水5/父ID/sha；已有登记（数组形状summary）显式传R双核', async () => {
  await withTempDir(async (dir) => {
    const { projectDir, workspaceEdc, draftSha } = seedEdcFormal(dir);
    await withHttpServer(edcHandler({
      workspaceEdc,
      draftSha,
      receiptPatch: (body) => {
        body.receipt.receiptId = 'receipt-edc-r3';
        body.receipt.revision = 5;
        body.receipt.identity.revision = 5;
        body.receipt.parentReceiptId = 'audited-1';
        body.verifiedArtifact.revision = 3;
        return body;
      },
    }), async ({ base, requests }) => {
      const runOnce = () => runEdcProject({
        ctx: {
          root: dir, roundId: 'E1', timeoutMin: 1, pollIntervalMs: 1, client: edcClient(),
          env: { SCORING_RECEIPT_AUTHORITY: '1' }, control: `${base}/api`,
          consumerRuns: { P1: 'run-consumer-1' }, token: TOKEN,
          importer: async () => { throw new Error('AP9C 单测不加载引擎'); },
          log: () => {},
        },
        project: { dir: 'P1', shortName: 'P1', projectId: 'proj-1', workspaceId: 'ws-1', projectDir },
      });
      const summaryPath = join(dir, '.runtime', 'train-20261218', 'SUMMARY', 'edc-build-round-E1-summary.json');
      const first = await runOnce();
      assert.equal(first.formalScoring, true, `failureCodes=${first.failureCodes.join(',')} reason=${first.failureReason}`);
      assert.equal(first.revision, 3);
      assert.equal(first.auditedRevision, 3);
      assert.equal(first.serialRevision, 5);
      assert.deepEqual(first.authoritativeIdentity, {
        tenantId: 't1', artifactId: 'art-1', revision: 3, auditedRevision: 3, serialRevision: 5,
        parentReceiptId: 'audited-1', sha256: draftSha, receiptId: 'receipt-edc-r3',
      });
      const consumeUrls = (from = 0) => requests.slice(from)
        .map((entry) => new URL(entry.url, 'http://localhost'))
        .filter((url) => url.pathname === '/api/delivery/final-receipts/consume');
      const firstConsume = consumeUrls()[0];
      assert.equal(firstConsume.searchParams.has('revision'), false, '首次无登记不应自报预期 R');
      // 已有登记（数组形状 summary，支持两种 summary 形状）：显式传 R=3 双核。
      mkdirSync(dirname(summaryPath), { recursive: true });
      writeFileSync(summaryPath, JSON.stringify([{ project: 'P1', shortName: 'P1', authoritativeIdentity: first.authoritativeIdentity }]));
      const beforeReplay = requests.length;
      const replay = await runOnce();
      assert.equal(replay.formalScoring, true);
      assert.equal(consumeUrls(beforeReplay)[0].searchParams.get('revision'), '3');
    });
  });
});
