import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  DEFAULT_APP_VERSION,
  DEFAULT_CONCURRENCY,
  DEFAULT_CONTROL,
  DEFAULT_KNOWLEDGE,
  DEFAULT_REGISTRY,
  DEFAULT_TIMEOUT_MIN,
  DEFAULT_TOKEN_ENV,
  assertConsumerRunsCoverSelection,
  parseArgs,
  parseConsumerRuns,
  resolveAppVersion,
} from './args.mjs';
import { buildGoalText } from './goal.mjs';
import { ensureInputWorkspace, inputWorkspaceName, prepareInputWorkspace } from './workspace.mjs';
import { latestDraftXml } from './resolve.mjs';
import { edcBuildLibPath, loadEdcBuildEngine } from './engine.mjs';
import { BENCHMARK_19_NOTE, scoreBuildRound } from './scoring.mjs';
import { buildWorkBody, computeEdcInputDigest, qcSealVerdict, resolveConsumerRunId, runProject } from './project.mjs';
import { createClient } from './client.mjs';
import { mergeRoundSummary } from './summary.mjs';
import { runPool } from '../dvp-learning-round/limits.mjs';

const withTempDir = async (fn) => {
  const dir = mkdtempSync(join(tmpdir(), 'edc-build-test-'));
  try {
    return await fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
};

function stubBenchmarkResult() {
  return {
    consistencyRate: 1,
    dimensions: Array.from({ length: 19 }, (_, index) => ({
      id: `dim-${index + 1}`, convention: '1', a: 'same', b: 'same', consistent: true,
    })),
    residuals: [],
  };
}

function seedProjectInputs(projectDir, { als = true } = {}) {
  mkdirSync(join(projectDir, 'workspace', '1-Protocal'), { recursive: true });
  mkdirSync(join(projectDir, 'workspace', '3-CRF'), { recursive: true });
  writeFileSync(join(projectDir, 'workspace', '1-Protocal', 'protocol.docx'), 'protocol');
  writeFileSync(join(projectDir, 'workspace', '3-CRF', 'crf.pdf'), 'crf');
  if (als) {
    mkdirSync(join(projectDir, 'workspace', '2-ALS'), { recursive: true });
    writeFileSync(join(projectDir, 'workspace', '2-ALS', 'manual.xls'), 'manual-als');
  }
}

test('参数默认值、appVersion 回落与工作创建请求体', () => {
  const args = parseArgs(['--round', 'E1']);
  assert.deepEqual(args, {
    registry: DEFAULT_REGISTRY,
    round: 'E1',
    projects: undefined,
    limit: undefined,
    concurrency: DEFAULT_CONCURRENCY,
    control: DEFAULT_CONTROL,
    knowledge: DEFAULT_KNOWLEDGE,
    appVersion: undefined,
    timeoutMin: DEFAULT_TIMEOUT_MIN,
    dryRun: false,
    tokenEnv: DEFAULT_TOKEN_ENV,
    consumerRuns: undefined,
    help: false,
  });
  assert.equal(args.concurrency, 2);
  assert.equal(args.timeoutMin, 300);
  assert.equal(args.tokenEnv, 'DSH_KNOWLEDGE_OPERATOR_TOKEN');
  assert.equal(resolveAppVersion(undefined, {}), DEFAULT_APP_VERSION);
  assert.equal(resolveAppVersion(undefined, { appVersion: '0.9.1' }), '0.9.1');
  assert.equal(resolveAppVersion('1.2.3', { appVersion: '0.9.1' }), '1.2.3');
  const parsed = parseArgs([
    '--round', 'E2', '--projects', 'a, b', '--limit', '1', '--concurrency', '3',
    '--control', 'http://127.0.0.1:4000/api/', '--knowledge', 'http://127.0.0.1:4001/',
    '--timeout-min', '5', '--app-version', '0.4.0', '--dry-run', '--token-env', 'ALT_TOKEN',
  ]);
  assert.deepEqual(parsed.projects, ['a', 'b']);
  assert.equal(parsed.limit, 1);
  assert.equal(parsed.concurrency, 3);
  assert.equal(parsed.control, 'http://127.0.0.1:4000/api');
  assert.equal(parsed.knowledge, 'http://127.0.0.1:4001');
  assert.equal(parsed.timeoutMin, 5);
  assert.equal(parsed.appVersion, '0.4.0');
  assert.equal(parsed.dryRun, true);
  assert.equal(parsed.tokenEnv, 'ALT_TOKEN');
  assert.throws(() => parseArgs([]), /ARGUMENT_REQUIRED/);
  assert.throws(() => parseArgs(['--round', 'E1', '--unknown']), /ARGUMENT_UNKNOWN/);

  const body = buildWorkBody({
    project: { projectId: 'proj-1' },
    roundId: 'E1',
    appVersion: '0.3.30',
    title: 'P1 EDC 构建 E1',
    workspaceId: 'ws-edc',
    goal: 'goal text',
  });
  assert.deepEqual(Object.keys(body).sort(), ['appId', 'appVersion', 'batch', 'goal', 'projectId', 'title', 'workspaceId']);
  assert.equal(body.appId, 'ec.build');
  assert.equal(body.batch, 'E1');
  assert.equal(body.workspaceId, 'ws-edc');
  assert.equal('scenarioId' in body, false);
});

test('生成轮目标文本含关键约束与绝对路径且不含 token', () => {
  const token = 'unit-fixture-credential-should-not-appear';
  const workspaceEdc = 'D:\\tmp\\p1\\workspace-edc';
  const goal = buildGoalText({ shortName: 'P1', roundId: 'E1', projectId: 'proj-1', workspaceEdc });
  for (const expected of [
    workspaceEdc,
    join(workspaceEdc, '1-Protocal'),
    join(workspaceEdc, '3-CRF'),
    join(workspaceEdc, '4-EDC-BUILD'),
    '生成之前不得读取任何人工交付的 ALS 或库设计文件；本项目的人工 ALS 不在本工作区内，也不要去工作区之外找。',
    'edc_build_from_design',
    `outDir 给 '${join(workspaceEdc, '4-EDC-BUILD')}'`,
    'edc_build_reconcile',
    'CRF Matrix',
    'specSummary',
    'warnings',
    '草稿待人工审核',
    '遵循 edc-build skill 里的临床业务标准与公司 Rave ALS 规范',
    '只实现了 Rave 适配器',
    '禁止向人提问',
  ]) {
    assert.ok(goal.includes(expected), `目标文本缺少: ${expected}`);
  }
  assert.equal(goal.includes('2-ALS'), false);
  assert.equal(goal.includes(token), false);
  assert.ok(!/Bearer\s+\S/i.test(goal));
  assert.ok(!goal.includes('Authorization'));
});

test('独立工作区只复制方案与 CRF 且不复制 2-ALS；每轮先清理旧副本；工作区按名复用或登记', async () => {
  await withTempDir(async (dir) => {
    const projectDir = join(dir, 'P1');
    seedProjectInputs(projectDir);
    const workspaceEdc = join(projectDir, 'workspace-edc');
    mkdirSync(join(workspaceEdc, '1-Protocal'), { recursive: true });
    mkdirSync(join(workspaceEdc, '3-CRF'), { recursive: true });
    writeFileSync(join(workspaceEdc, '1-Protocal', 'stale-protocol.docx'), 'stale');
    writeFileSync(join(workspaceEdc, '3-CRF', 'stale-crf.pdf'), 'stale');
    const prepared = prepareInputWorkspace({ projectDir, workspaceEdc });
    assert.deepEqual(prepared.copied, ['1-Protocal', '3-CRF']);
    assert.equal(existsSync(join(workspaceEdc, '1-Protocal', 'protocol.docx')), true);
    assert.equal(existsSync(join(workspaceEdc, '3-CRF', 'crf.pdf')), true);
    assert.equal(existsSync(join(workspaceEdc, '1-Protocal', 'stale-protocol.docx')), false);
    assert.equal(existsSync(join(workspaceEdc, '3-CRF', 'stale-crf.pdf')), false);
    assert.equal(existsSync(join(workspaceEdc, '2-ALS')), false);
    assert.equal(existsSync(join(projectDir, 'workspace', '2-ALS', 'manual.xls')), true);

    const calls = [];
    const clientMissing = {
      listProjectWorkspaces: async (projectId) => {
        calls.push(['list', projectId]);
        return { status: 200, json: { items: [] } };
      },
      registerProjectWorkspace: async (projectId, body) => {
        calls.push(['register', projectId, body]);
        return { status: 201, json: { workspaceId: 'ws-new', name: body.name, directory: body.directory } };
      },
    };
    const created = await ensureInputWorkspace({
      client: clientMissing, projectId: 'proj-1', name: inputWorkspaceName('P1'), directory: workspaceEdc,
    });
    assert.equal(created.registered, true);
    assert.equal(created.workspaceId, 'ws-new');
    assert.equal(calls.length, 2);
    assert.deepEqual(calls[1], ['register', 'proj-1', { name: 'P1-edc-input', directory: workspaceEdc }]);

    const existingCalls = [];
    const clientExisting = {
      listProjectWorkspaces: async () => {
        existingCalls.push('list');
        return { status: 200, json: { items: [{ workspaceId: 'ws-old', name: 'P1-edc-input', directory: workspaceEdc }] } };
      },
      registerProjectWorkspace: async () => {
        existingCalls.push('register');
        throw new Error('已登记不应再次登记');
      },
    };
    const reused = await ensureInputWorkspace({
      client: clientExisting, projectId: 'proj-1', name: inputWorkspaceName('P1'), directory: workspaceEdc,
    });
    assert.equal(reused.registered, false);
    assert.equal(reused.workspaceId, 'ws-old');
    assert.deepEqual(existingCalls, ['list']);
  });
});

test('独立工作区若已存在 2-ALS 则保守拒绝继续', async () => {
  await withTempDir(async (dir) => {
    const projectDir = join(dir, 'P1');
    seedProjectInputs(projectDir);
    const workspaceEdc = join(projectDir, 'workspace-edc');
    mkdirSync(join(workspaceEdc, '2-ALS'), { recursive: true });
    assert.throws(
      () => prepareInputWorkspace({ projectDir, workspaceEdc }),
      (error) => error.code === 'WORKSPACE_CONTAINS_ALS',
    );
  });
});

test('清理副本前核对路径前缀，越界工作区拒绝删除', async () => {
  await withTempDir(async (dir) => {
    const projectDir = join(dir, 'P1');
    seedProjectInputs(projectDir);
    const outside = join(dir, 'outside-workspace');
    mkdirSync(join(outside, '1-Protocal'), { recursive: true });
    writeFileSync(join(outside, '1-Protocal', 'keep.docx'), 'keep');
    assert.throws(
      () => prepareInputWorkspace({ projectDir, workspaceEdc: outside }),
      (error) => error.code === 'WORKSPACE_PATH_INVALID',
    );
    assert.equal(existsSync(join(outside, '1-Protocal', 'keep.docx')), true);
  });
});

test('评分侧找不到草稿时记失败而不是抛异常', async () => {
  await withTempDir(async (dir) => {
    const projectDir = join(dir, 'P1');
    seedProjectInputs(projectDir);
    const workspaceEdc = join(projectDir, 'workspace-edc');
    const draftDir = join(workspaceEdc, '4-EDC-BUILD', 'edc-build');
    mkdirSync(draftDir, { recursive: true });
    writeFileSync(join(draftDir, 'E0-draft.xml'), '<workbook>old-round</workbook>');
    const scored = await scoreBuildRound({
      root: dir, projectDir, roundId: 'E1', runId: 'run-1', workspaceEdc,
    });
    assert.deepEqual(scored.draft, { produced: false, path: null });
    assert.deepEqual(scored.failureCodes, ['DRAFT_XML_MISSING']);
    assert.equal(scored.alsDiff.error, 'DRAFT_XML_MISSING');
    assert.equal(scored.benchmark19.computed, false);
    assert.equal(scored.benchmark19.reason, BENCHMARK_19_NOTE);
  });
});

test('缺 lib 时给出清晰错误；库导出缺失也有稳定错误码', async () => {
  await withTempDir(async (dir) => {
    const libPath = edcBuildLibPath(dir);
    await assert.rejects(
      () => loadEdcBuildEngine({ root: dir }),
      (error) => error.code === 'EDC_BUILD_LIB_MISSING' && error.message.includes(libPath),
    );
    mkdirSync(join(dir, 'plugins', 'edc-build', 'lib'), { recursive: true });
    writeFileSync(libPath, '// synthetic lib entry\n');
    await assert.rejects(
      () => loadEdcBuildEngine({ root: dir, importer: async () => ({}) }),
      (error) => error.code === 'EDC_BUILD_LIB_EXPORT_MISSING' && error.message.includes('alsDiffRound'),
    );
    await assert.rejects(
      () => loadEdcBuildEngine({ root: dir, importer: async () => ({ alsDiffRound: async () => ({}) }) }),
      (error) => error.code === 'EDC_BUILD_LIB_EXPORT_MISSING' && error.message.includes('benchmarkWorkbooks'),
    );
    const loaded = await loadEdcBuildEngine({
      root: dir,
      importer: async () => ({ alsDiffRound: async () => ({}), benchmarkWorkbooks: async () => stubBenchmarkResult() }),
    });
    assert.equal(typeof loaded.benchmarkWorkbooks, 'function');
  });
});

test('评分侧有草稿但缺 lib 时记失败不抛异常；有引擎时调用 alsDiffRound 并汇总', async () => {
  await withTempDir(async (dir) => {
    const projectDir = join(dir, 'P1');
    seedProjectInputs(projectDir);
    const workspaceEdc = join(projectDir, 'workspace-edc');
    const draftDir = join(workspaceEdc, '4-EDC-BUILD', 'edc-build');
    mkdirSync(draftDir, { recursive: true });
    writeFileSync(join(draftDir, 'E1-draft.xml'), '<workbook/>');
    writeFileSync(join(draftDir, 'E0-draft.xml'), '<workbook>old</workbook>');
    writeFileSync(join(draftDir, 'old.txt'), 'ignore');
    const missingLib = await scoreBuildRound({ root: dir, projectDir, roundId: 'E1', runId: 'run-1', workspaceEdc });
    assert.equal(missingLib.draft.produced, true);
    assert.ok(missingLib.failureCodes.includes('EDC_BUILD_LIB_MISSING'));

    mkdirSync(join(dir, 'plugins', 'edc-build', 'lib'), { recursive: true });
    writeFileSync(edcBuildLibPath(dir), '// synthetic lib entry\n');
    let captured = null;
    let capturedBenchmark = null;
    const importer = async () => ({
      alsDiffRound: async (input) => {
        captured = input;
        return {
          metrics: { overall: 0.5 },
          manifest: { differingTotal: 3 },
          files: { excelPath: 'x.xlsx' },
        };
      },
      benchmarkWorkbooks: async (input) => {
        capturedBenchmark = input;
        return { ...stubBenchmarkResult(), consistencyRate: 0.8421 };
      },
    });
    const scored = await scoreBuildRound({
      root: dir, projectDir, roundId: 'E1', runId: 'run-9', workspaceEdc, importer,
    });
    assert.deepEqual(scored.failureCodes, []);
    assert.equal(scored.diffTotal, 3);
    assert.deepEqual(scored.alsDiff.metrics, { overall: 0.5 });
    assert.equal(captured.roundId, 'E1');
    assert.equal(captured.runId, 'run-9');
    assert.equal(captured.outDir, join(workspaceEdc, '4-EDC-BUILD', 'comparison', 'E1'));
    assert.equal(captured.baselineFileName, 'manual.xls');
    assert.equal(captured.generatedFileName, 'E1-draft.xml');
    assert.equal(Buffer.isBuffer(captured.baseline), true);
    assert.equal(captured.generated.toString('utf8'), '<workbook/>');
    assert.equal(capturedBenchmark.baselineFileName, 'manual.xls');
    assert.equal(capturedBenchmark.generatedFileName, 'E1-draft.xml');
    assert.equal(Buffer.isBuffer(capturedBenchmark.baseline), true);
    assert.equal(capturedBenchmark.generated.toString('utf8'), '<workbook/>');
    assert.equal(scored.benchmark19.computed, true);
    assert.equal(scored.benchmark19.consistencyRate, 0.8421);
    assert.equal(scored.benchmark19.dimensions.length, 19);
    assert.deepEqual(scored.benchmark19.residuals, []);
  });
});

test('19 维基准失败时保留 alsDiff 评分与 failureCodes，仅把 benchmark19 记为未算', async () => {
  await withTempDir(async (dir) => {
    const projectDir = join(dir, 'P1');
    seedProjectInputs(projectDir);
    const workspaceEdc = join(projectDir, 'workspace-edc');
    const draftDir = join(workspaceEdc, '4-EDC-BUILD', 'edc-build');
    mkdirSync(draftDir, { recursive: true });
    writeFileSync(join(draftDir, 'E1-draft.xml'), '<workbook/>');
    mkdirSync(join(dir, 'plugins', 'edc-build', 'lib'), { recursive: true });
    writeFileSync(edcBuildLibPath(dir), '// synthetic lib entry\n');
    const importer = async () => ({
      alsDiffRound: async () => ({ metrics: { overall: 1 }, manifest: { differingTotal: 2 }, files: { excelPath: 'y.xlsx' } }),
      benchmarkWorkbooks: async () => {
        const error = new Error('基准解析失败');
        error.code = 'ALS_XML_INVALID';
        throw error;
      },
    });
    const scored = await scoreBuildRound({
      root: dir, projectDir, roundId: 'E1', runId: 'run-3', workspaceEdc, importer,
    });
    assert.deepEqual(scored.failureCodes, []);
    assert.equal(scored.diffTotal, 2);
    assert.deepEqual(scored.alsDiff.metrics, { overall: 1 });
    assert.equal(scored.alsDiff.error, null);
    assert.equal(scored.benchmark19.computed, false);
    assert.match(scored.benchmark19.reason, /ALS_XML_INVALID/);
    assert.match(scored.benchmark19.reason, /基准解析失败/);
  });
});

test('草稿只按本轮 roundId 选取，旧轮文件不参与比较', async () => {
  await withTempDir(async (dir) => {
    assert.equal(latestDraftXml(join(dir, 'none'), 'E1'), null);
    writeFileSync(join(dir, 'E0-draft.xml'), 'old');
    writeFileSync(join(dir, 'E1-draft.xml'), 'current');
    writeFileSync(join(dir, 'c.ndjson'), 'c');
    const current = join(dir, 'E1-draft.xml');
    const older = new Date(Date.now() - 5000);
    utimesSync(join(dir, 'E0-draft.xml'), new Date(), new Date());
    utimesSync(current, older, older);
    assert.equal(latestDraftXml(dir, 'E1'), current);
    assert.equal(latestDraftXml(dir, 'E2'), null);
    const roundDir = join(dir, 'E2');
    mkdirSync(roundDir, { recursive: true });
    writeFileSync(join(roundDir, 'draft.xml'), 'round-subdir');
    assert.equal(latestDraftXml(dir, 'E2'), join(roundDir, 'draft.xml'));
  });
});

test('单个项目抛错时整轮仍产出汇总且其余项目结果保留', async () => {
  await withTempDir(async (dir) => {
    mkdirSync(join(dir, 'plugins', 'edc-build', 'lib'), { recursive: true });
    writeFileSync(edcBuildLibPath(dir), '// synthetic lib entry\n');
    const goodDir = join(dir, 'P1');
    seedProjectInputs(goodDir);
    const goodWorkspaceEdc = join(goodDir, 'workspace-edc');
    const draftDir = join(goodWorkspaceEdc, '4-EDC-BUILD', 'edc-build');
    mkdirSync(draftDir, { recursive: true });
    writeFileSync(join(draftDir, 'E1-draft.xml'), '<workbook/>');
    const goodDraftSha = createHash('sha256').update(readFileSync(join(draftDir, 'E1-draft.xml'))).digest('hex');
    const badDir = join(dir, 'Broken');
    seedProjectInputs(badDir);
    mkdirSync(join(badDir, 'workspace-edc', '2-ALS'), { recursive: true });
    const view = {
      steps: [
        { stepId: 'lead', state: 'DONE', runId: 'run-lead' },
        { stepId: 'review', roleId: 'clinical.qc', state: 'DONE', runId: 'run-qc' },
      ],
    };
    const client = {
      listProjectWorkspaces: async () => ({ status: 200, json: { items: [] } }),
      registerProjectWorkspace: async (projectId, body) => ({
        status: 201,
        json: { workspaceId: `ws-${projectId}`, name: body.name, directory: body.directory },
      }),
      createWork: async () => ({ status: 201, json: { workId: 'work-1' } }),
      startFormation: async () => ({ status: 201, json: { ok: true } }),
      getFormation: async () => ({ status: 200, json: view }),
    };
    const ctx = {
      root: dir,
      roundId: 'E1',
      timeoutMin: 1,
      pollIntervalMs: 1,
      client,
      env: { SCORING_RECEIPT_AUTHORITY: '1', DSH_CONTROL_BASE: 'http://ctl/api' },
      consumerRuns: { P1: 'run-consumer-1' },
      token: 'unit-fixture-credential',
      fetchImpl: async () => {
        const inputDigest = computeEdcInputDigest({
          workspaceEdc: goodWorkspaceEdc, appVersion: DEFAULT_APP_VERSION, roundId: 'E1',
        });
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({
            receipt: formalReceipt({ draftSha: goodDraftSha, inputDigest }),
            verdict: { authorized: true, consumerRunId: 'run-consumer-1', purpose: 'scoring' },
            verifiedArtifact: { artifactId: 'art-1', revision: 1, sha256: goodDraftSha },
          }),
        };
      },
      importer: async () => ({
        alsDiffRound: async () => ({ metrics: { overall: 1 }, manifest: { differingTotal: 0 }, files: {} }),
        benchmarkWorkbooks: async () => stubBenchmarkResult(),
      }),
      log: () => {},
    };
    const good = { dir: 'P1', shortName: 'P1', projectId: 'proj-1', workspaceId: 'ws-1', projectDir: goodDir };
    const bad = { dir: 'Broken', shortName: 'Broken', projectId: 'proj-2', workspaceId: 'ws-2', projectDir: badDir };
    const summaries = await runPool([good, bad], 2, (project) => runProject({ ctx, project }));
    assert.equal(summaries[0].status, 'SUCCEEDED');
    assert.equal(summaries[1].status, 'FAILED');
    assert.ok(summaries[1].failureCodes.includes('WORKSPACE_CONTAINS_ALS'));
    const path = mergeRoundSummary({ root: dir, roundId: 'E1', summaries });
    const stored = JSON.parse(readFileSync(path, 'utf8'));
    assert.deepEqual(stored.projects.map((item) => item.project), ['Broken', 'P1']);
    assert.equal(stored.projects.find((item) => item.project === 'P1').status, 'SUCCEEDED');
    assert.equal(stored.projects.find((item) => item.project === 'P1').benchmark19.computed, true);
    assert.equal(stored.projects.find((item) => item.project === 'P1').benchmark19.dimensions.length, 19);
  });
});

test('队形步骤 FAILED 时立即结束等待并记 FORMATION_FAILED，不再超时空等', async () => {
  await withTempDir(async (dir) => {
    mkdirSync(join(dir, 'plugins', 'edc-build', 'lib'), { recursive: true });
    writeFileSync(edcBuildLibPath(dir), '// synthetic lib entry\n');
    const projectDir = join(dir, 'P1');
    seedProjectInputs(projectDir);
    const workspaceEdc = join(projectDir, 'workspace-edc');
    const draftDir = join(workspaceEdc, '4-EDC-BUILD', 'edc-build');
    mkdirSync(draftDir, { recursive: true });
    writeFileSync(join(draftDir, 'E1-draft.xml'), '<workbook/>');
    const view = {
      steps: [
        { stepId: 'lead', roleId: 'clinical.dm-programmer', state: 'FAILED', runId: 'run-lead', lastReason: '构建器异常' },
        { stepId: 'review', roleId: 'clinical.qc', state: 'PENDING', runId: null, lastReason: null },
      ],
    };
    let polls = 0;
    const client = {
      listProjectWorkspaces: async () => ({ status: 200, json: { items: [] } }),
      registerProjectWorkspace: async (projectId, body) => ({
        status: 201,
        json: { workspaceId: `ws-${projectId}`, name: body.name, directory: body.directory },
      }),
      createWork: async () => ({ status: 201, json: { workId: 'work-failed' } }),
      startFormation: async () => ({ status: 201, json: { ok: true } }),
      getFormation: async () => { polls += 1; return { status: 200, json: view }; },
    };
    const summary = await runProject({
      ctx: {
        root: dir,
        roundId: 'E1',
        timeoutMin: 1,
        pollIntervalMs: 20_000,
        client,
        now: () => 0,
        sleep: async () => { throw new Error('队形失败不应等待'); },
        importer: async () => ({
          alsDiffRound: async () => ({ metrics: { overall: 1 }, manifest: { differingTotal: 0 }, files: {} }),
          benchmarkWorkbooks: async () => stubBenchmarkResult(),
        }),
        log: () => {},
      },
      project: { dir: 'P1', shortName: 'P1', projectId: 'proj-1', workspaceId: 'ws-1', projectDir },
    });
    assert.equal(polls, 1);
    assert.equal(summary.formation.timedOut, false);
    assert.equal(summary.formation.failedSteps[0].stepId, 'lead');
    assert.ok(summary.failureCodes.includes('FORMATION_FAILED'));
    assert.ok(!summary.failureCodes.includes('FORMATION_TIMEOUT'));
    assert.ok(summary.failureReason.includes('lead'));
  });
});

test('dry-run 只打印步骤与目标文本，不调用 fetch、不复制文件', async () => {
  await withTempDir(async (dir) => {
    const projectDir = join(dir, 'P1');
    seedProjectInputs(projectDir);
    let fetchCalls = 0;
    const client = createClient({
      controlBase: 'http://ctl/api',
      knowledgeBase: 'http://kn',
      token: 'unit-fixture-credential',
      fetchImpl: async () => {
        fetchCalls += 1;
        throw new Error('dry-run 不应调用 fetch');
      },
    });
    const logs = [];
    const result = await runProject({
      ctx: {
        root: dir,
        roundId: 'E1',
        timeoutMin: 300,
        dryRun: true,
        client,
        pollIntervalMs: 0,
        log: (line) => logs.push(line),
      },
      project: { dir: 'P1', shortName: 'P1', projectId: 'proj-1', workspaceId: 'ws-1', projectDir },
    });
    assert.equal(result.dryRun, true);
    assert.equal(fetchCalls, 0);
    assert.equal(existsSync(join(projectDir, 'workspace-edc')), false);
    const output = logs.join('\n');
    const workspaceEdc = join(projectDir, 'workspace-edc');
    assert.ok(output.includes(workspaceEdc));
    assert.ok(output.includes(`scenarioId='edc.build'`));
    assert.ok(output.includes('edc_build_from_design'));
    assert.ok(output.includes('生成之前不得读取任何人工交付的 ALS 或库设计文件'));
    assert.ok(!/Bearer\s+\S|unit-fixture-credential/i.test(output));
  });
});

// ---------------------------------------------------------------------------
// REV-DSH r5-A：EDC 正式链——显式受权消费 run + 真实终态 + QC 同版封存，全部通过才写评分产物；
// 任一环节失败只诊断，不写 metrics/对照文件；开关关保持旧行为。
// ---------------------------------------------------------------------------

function formalReceipt({ draftSha, inputDigest, artifactId = 'art-1', projectId = 'proj-1' } = {}) {
  return {
    schemaVersion: 'final-receipt/v1',
    receiptId: 'receipt-1',
    state: 'ACTIVE',
    terminalState: 'COMPLETE',
    receiptType: 'final',
    identity: { tenantId: 't1', projectId, artifactId, revision: 1 },
    revision: 1,
    artifactId,
    producerRunId: 'run-lead-1',
    formationId: 'formation-1',
    reviewAttemptId: 'review-1',
    eligibility: { state: 'ELIGIBLE' },
    digests: { input: inputDigest ?? null },
    artifact: { sha256: draftSha },
  };
}

function formalClient(view) {
  return {
    listProjectWorkspaces: async () => ({ status: 200, json: { items: [] } }),
    registerProjectWorkspace: async (projectId, body) => ({
      status: 201,
      json: { workspaceId: `ws-${projectId}`, name: body.name, directory: body.directory },
    }),
    createWork: async () => ({ status: 201, json: { workId: 'work-formal' } }),
    startFormation: async () => ({ status: 201, json: { ok: true } }),
    getFormation: async () => ({ status: 200, json: view }),
  };
}

const formalDoneView = {
  steps: [
    { stepId: 'lead', state: 'DONE', runId: 'run-lead-1' },
    { stepId: 'review', roleId: 'clinical.qc', state: 'DONE', runId: 'run-qc-1' },
  ],
};

async function seedFormalDraft(dir) {
  const projectDir = join(dir, 'P1');
  seedProjectInputs(projectDir);
  const workspaceEdc = join(projectDir, 'workspace-edc');
  const draftDir = join(workspaceEdc, '4-EDC-BUILD', 'edc-build');
  mkdirSync(draftDir, { recursive: true });
  const draftPath = join(draftDir, 'E1-draft.xml');
  writeFileSync(draftPath, '<workbook/>');
  const draftSha = createHash('sha256').update(readFileSync(draftPath)).digest('hex');
  return { projectDir, workspaceEdc, draftPath, draftSha };
}

/** A6：受控本地回环 HTTP 服务（127.0.0.1 随机端口），只服务控制面消费端点，校验鉴权头，不访问外网。 */
async function withReceiptServer(respond, fn) {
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

test('REV-DSH r5-A 正向：显式受权消费 run + QC 同版封存 + 终态 COMPLETE 才写评分产物', async () => {
  await withTempDir(async (dir) => {
    mkdirSync(join(dir, 'plugins', 'edc-build', 'lib'), { recursive: true });
    writeFileSync(edcBuildLibPath(dir), '// synthetic lib entry\n');
    const { projectDir, workspaceEdc, draftSha } = await seedFormalDraft(dir);
    const token = 'unit-fixture-synthetic-operator-token';
    await withReceiptServer((req) => {
      if (req.headers.authorization !== `Bearer ${token}`) return { status: 401, body: { code: 'UNAUTHENTICATED' } };
      const inputDigest = computeEdcInputDigest({ workspaceEdc, appVersion: DEFAULT_APP_VERSION, roundId: 'E1' });
      return {
        status: 200,
        body: {
          receipt: formalReceipt({ draftSha, inputDigest }),
          verdict: { authorized: true, consumerRunId: 'run-consumer-1', purpose: 'scoring' },
          verifiedArtifact: { artifactId: 'art-1', revision: 1, sha256: draftSha },
        },
      };
    }, async ({ base, requests }) => {
      const logs = [];
      const summary = await runProject({
        ctx: {
          root: dir,
          roundId: 'E1',
          timeoutMin: 1,
          pollIntervalMs: 1,
          client: formalClient(formalDoneView),
          env: { SCORING_RECEIPT_AUTHORITY: '1', DSH_CONTROL_BASE: `${base}/api` },
          consumerRuns: { P1: 'run-consumer-1' },
          token,
          importer: async () => ({
            alsDiffRound: async () => ({ metrics: { overall: 1 }, manifest: { differingTotal: 0 }, files: {} }),
            benchmarkWorkbooks: async () => stubBenchmarkResult(),
          }),
          log: (line) => logs.push(line),
        },
        project: { dir: 'P1', shortName: 'P1', projectId: 'proj-1', workspaceId: 'ws-1', projectDir },
      });
      assert.equal(requests.length, 1);
      assert.ok(requests[0].url.includes('consumerRunId=run-consumer-1'), '控制面按显式 consumerRunId 授权');
      assert.equal(requests[0].headers.authorization, `Bearer ${token}`);
      assert.equal(requests[0].headers['x-dsh-kind'], 'operator');
      assert.equal(summary.terminalState, 'COMPLETE');
      assert.equal(summary.formalScoring, true);
      assert.equal(summary.receiptId, 'receipt-1');
      assert.equal(summary.revision, 1);
      assert.equal(summary.controlBase, `${base}/api`);
      assert.equal(summary.runId, 'run-lead-1');
      assert.equal(summary.inputReceiptReconciled, true);
      assert.equal(summary.expectedDigestSource, 'control-plane-verified-artifact');
      assert.equal(summary.status, 'SUCCEEDED');
      assert.deepEqual(summary.failureCodes, []);
      assert.deepEqual(summary.alsDiff.metrics, { overall: 1 });
      assert.ok(existsSync(join(workspaceEdc, '4-EDC-BUILD', 'comparison', 'E1')));
      assert.equal(JSON.stringify(summary).includes(token), false);
      assert.equal(logs.join('\n').includes(token), false);
    });
  });
});

test('A6/CR01 反向：控制面消费 401（凭据无效/无权）时 EDC 正式评分阻断、仅诊断且不写正式产物', async () => {
  await withTempDir(async (dir) => {
    mkdirSync(join(dir, 'plugins', 'edc-build', 'lib'), { recursive: true });
    writeFileSync(edcBuildLibPath(dir), '// synthetic lib entry\n');
    const { projectDir, workspaceEdc } = await seedFormalDraft(dir);
    const token = 'unit-fixture-synthetic-operator-token-401';
    await withReceiptServer(() => ({ status: 401, body: { code: 'UNAUTHENTICATED' } }), async ({ base, requests }) => {
      const summary = await runProject({
        ctx: {
          root: dir,
          roundId: 'E1',
          timeoutMin: 1,
          pollIntervalMs: 1,
          client: formalClient(formalDoneView),
          env: { SCORING_RECEIPT_AUTHORITY: '1', DSH_CONTROL_BASE: `${base}/api` },
          consumerRuns: { P1: 'run-consumer-1' },
          token,
          importer: async () => { throw new Error('401 不得进入正式评分'); },
          log: () => {},
        },
        project: { dir: 'P1', shortName: 'P1', projectId: 'proj-1', workspaceId: 'ws-1', projectDir },
      });
      assert.equal(requests.length, 1);
      assert.equal(requests[0].headers.authorization, `Bearer ${token}`);
      assert.ok(summary.failureCodes.includes('RECEIPT_SOURCE_UNAVAILABLE'));
      assert.ok(summary.failureCodes.includes('FORMAL_STATE_NOT_COMPLETE'));
      assert.equal(summary.formalScoring, false);
      assert.equal(summary.status, 'PARTIAL');
      assert.equal(summary.alsDiff.metrics, null);
      assert.equal(summary.diffTotal, null);
      const comparisonDir = join(workspaceEdc, '4-EDC-BUILD', 'comparison', 'E1');
      assert.equal(existsSync(join(comparisonDir, 'build-round-summary.json')), true);
      assert.deepEqual(readdirSync(comparisonDir).filter((name) => !name.endsWith('.json')), []);
    });
  });
});

test('REV-DSH r5-A 反向：正式链缺显式受权消费 run 时不取 lead、不写任何评分产物', async () => {
  await withTempDir(async (dir) => {
    mkdirSync(join(dir, 'plugins', 'edc-build', 'lib'), { recursive: true });
    writeFileSync(edcBuildLibPath(dir), '// synthetic lib entry\n');
    const { projectDir, workspaceEdc } = await seedFormalDraft(dir);
    let fetchCalls = 0;
    const summary = await runProject({
      ctx: {
        root: dir,
        roundId: 'E1',
        timeoutMin: 1,
        pollIntervalMs: 1,
        client: formalClient(formalDoneView),
        env: { SCORING_RECEIPT_AUTHORITY: '1', DSH_CONTROL_BASE: 'http://ctl/api' },
        fetchImpl: async () => { fetchCalls += 1; throw new Error('缺受权消费 run 时不得请求控制面'); },
        importer: async () => { throw new Error('未放行正式评分时不得加载评分引擎'); },
        log: () => {},
      },
      project: { dir: 'P1', shortName: 'P1', projectId: 'proj-1', workspaceId: 'ws-1', projectDir },
    });
    assert.equal(fetchCalls, 0);
    assert.ok(summary.failureCodes.includes('CONSUMER_RUN_MISSING'));
    assert.ok(summary.failureCodes.includes('FORMAL_STATE_NOT_COMPLETE'));
    assert.equal(summary.formalScoring, false);
    assert.equal(summary.status, 'PARTIAL');
    assert.equal(summary.draft.produced, true);
    assert.equal(summary.alsDiff.metrics, null);
    assert.equal(summary.diffTotal, null);
    const comparisonDir = join(workspaceEdc, '4-EDC-BUILD', 'comparison', 'E1');
    assert.equal(existsSync(join(comparisonDir, 'build-round-summary.json')), true);
    assert.deepEqual(readdirSync(comparisonDir).filter((name) => !name.endsWith('.json')), []);
  });
});

test('REV-DSH r5-A 反向：磁盘终稿与 QC 封存不同版判 STALE_ARTIFACT，只诊断不评分', async () => {
  await withTempDir(async (dir) => {
    mkdirSync(join(dir, 'plugins', 'edc-build', 'lib'), { recursive: true });
    writeFileSync(edcBuildLibPath(dir), '// synthetic lib entry\n');
    const { projectDir, workspaceEdc, draftSha } = await seedFormalDraft(dir);
    const otherSha = createHash('sha256').update('other-version').digest('hex');
    assert.notEqual(otherSha, draftSha);
    let fetchCalls = 0;
    const fetchImpl = async () => {
      fetchCalls += 1;
      const inputDigest = computeEdcInputDigest({ workspaceEdc, appVersion: DEFAULT_APP_VERSION, roundId: 'E1' });
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({
          receipt: formalReceipt({ draftSha: otherSha, inputDigest }),
          verdict: { authorized: true, consumerRunId: 'run-consumer-1', purpose: 'scoring' },
          verifiedArtifact: { artifactId: 'art-1', revision: 1, sha256: otherSha },
        }),
      };
    };
    const summary = await runProject({
      ctx: {
        root: dir,
        roundId: 'E1',
        timeoutMin: 1,
        pollIntervalMs: 1,
        client: formalClient(formalDoneView),
        env: { SCORING_RECEIPT_AUTHORITY: '1', DSH_CONTROL_BASE: 'http://ctl/api' },
        consumerRuns: { P1: 'run-consumer-1' },
        fetchImpl,
        importer: async () => { throw new Error('终态非 COMPLETE 时不得加载评分引擎'); },
        log: () => {},
      },
      project: { dir: 'P1', shortName: 'P1', projectId: 'proj-1', workspaceId: 'ws-1', projectDir },
    });
    assert.equal(fetchCalls, 1);
    assert.equal(summary.terminalState, 'STALE_ARTIFACT');
    assert.ok(summary.failureCodes.includes('FORMAL_STATE_NOT_COMPLETE'));
    assert.equal(summary.formalScoring, false);
    assert.equal(summary.alsDiff.metrics, null);
    assert.equal(summary.status, 'PARTIAL');
  });
});

test('A6/CR05 兼容：SCORING_RECEIPT_AUTHORITY 关时仅诊断，不写正式评分/对照产物且非零退出', async () => {
  await withTempDir(async (dir) => {
    mkdirSync(join(dir, 'plugins', 'edc-build', 'lib'), { recursive: true });
    writeFileSync(edcBuildLibPath(dir), '// synthetic lib entry\n');
    const { projectDir, workspaceEdc } = await seedFormalDraft(dir);
    let fetchCalls = 0;
    const summary = await runProject({
      ctx: {
        root: dir,
        roundId: 'E1',
        timeoutMin: 1,
        pollIntervalMs: 1,
        client: formalClient(formalDoneView),
        env: {},
        fetchImpl: async () => { fetchCalls += 1; throw new Error('开关关时不得请求控制面'); },
        importer: async () => { throw new Error('开关关时仅诊断，不得加载评分引擎'); },
        log: () => {},
      },
      project: { dir: 'P1', shortName: 'P1', projectId: 'proj-1', workspaceId: 'ws-1', projectDir },
    });
    assert.equal(fetchCalls, 0);
    assert.equal(summary.formalScoring, false);
    assert.equal(summary.terminalState, null);
    assert.ok(summary.failureCodes.includes('SCORING_RECEIPT_AUTHORITY_DISABLED'));
    assert.equal(summary.status, 'PARTIAL');
    assert.equal(summary.draft.produced, true);
    assert.equal(summary.alsDiff.metrics, null);
    assert.equal(summary.alsDiff.error, 'SCORING_RECEIPT_AUTHORITY_DISABLED');
    assert.equal(summary.diffTotal, null);
    const comparisonDir = join(workspaceEdc, '4-EDC-BUILD', 'comparison', 'E1');
    assert.equal(existsSync(join(comparisonDir, 'build-round-summary.json')), true);
    assert.deepEqual(readdirSync(comparisonDir).filter((name) => !name.endsWith('.json')), []);
  });
});

test('REV-DSH r5-A 参数：--consumer-runs 按项目解析、非法形状与越界项目拒绝', () => {
  assert.deepEqual(
    parseArgs(['--round', 'E1', '--consumer-runs', 'P1=run-a, P2=run-b']).consumerRuns,
    { P1: 'run-a', P2: 'run-b' },
  );
  assert.throws(() => parseArgs(['--round', 'E1', '--consumer-runs', 'bad']), /ARGUMENT_INVALID/);
  assert.throws(() => parseArgs(['--round', 'E1', '--consumer-runs', 'P1=']), /ARGUMENT_INVALID/);
  assert.throws(() => parseArgs(['--round', 'E1', '--consumer-runs', 'P1=a=b']), /ARGUMENT_INVALID/);
  assert.throws(() => parseArgs(['--round', 'E1', '--consumer-runs', 'P1=run-a,P1=run-b']), /ARGUMENT_INVALID/);
  assert.equal(assertConsumerRunsCoverSelection(undefined, ['P1']), undefined);
  assert.equal(assertConsumerRunsCoverSelection({ P1: 'run-a' }, ['P1', 'P2']), undefined);
  assert.throws(() => assertConsumerRunsCoverSelection({ P1: 'run-a', Ghost: 'run-x' }, ['P1']), /Ghost/);
});

test('A9 EDC 去占位：scoreBuildRound 缺 runId/空白/scoring 占位拒绝，不加载引擎', async () => {
  await withTempDir(async (dir) => {
    const projectDir = join(dir, 'P1');
    seedProjectInputs(projectDir);
    const workspaceEdc = join(projectDir, 'workspace-edc');
    const draftDir = join(workspaceEdc, '4-EDC-BUILD', 'edc-build');
    mkdirSync(draftDir, { recursive: true });
    writeFileSync(join(draftDir, 'E1-draft.xml'), '<workbook/>');
    let importerCalls = 0;
    for (const badRunId of [undefined, null, '', '   ', 'scoring']) {
      const scored = await scoreBuildRound({
        root: dir,
        projectDir,
        roundId: 'E1',
        runId: badRunId,
        workspaceEdc,
        importer: async () => { importerCalls += 1; throw new Error('占位 runId 不得加载引擎'); },
      });
      assert.ok(scored.failureCodes.includes('RUN_ID_INVALID'), `应拒绝 runId=${String(badRunId)}`);
      assert.equal(scored.alsDiff.error, 'RUN_ID_INVALID');
      assert.equal(scored.diffTotal, null);
      assert.equal(scored.benchmark19.computed, false);
    }
    assert.equal(importerCalls, 0);
  });
});

test('REV-DSH r5-A 纯函数：受权消费 run 只认显式来源，QC 同版封存判定', () => {
  assert.equal(resolveConsumerRunId({ consumerRuns: { P1: ' run-a ' } }, { dir: 'P1' }), 'run-a');
  assert.equal(resolveConsumerRunId({ consumer: { consumerRunId: 'run-b' } }, { dir: 'P1' }), 'run-b');
  assert.equal(resolveConsumerRunId({ consumerRuns: {} }, { dir: 'P1' }), null);
  assert.equal(resolveConsumerRunId(null, { dir: 'P1' }), null);
  const shaA = createHash('sha256').update('a').digest('hex');
  const shaB = createHash('sha256').update('b').digest('hex');
  assert.deepEqual(qcSealVerdict(shaA, shaA), { status: 'match', reason: null });
  assert.deepEqual(qcSealVerdict(shaA, shaB), { status: 'mismatch', reason: 'ARTIFACT_DIGEST_MISMATCH' });
  assert.equal(qcSealVerdict(null, shaA).reason, 'ACTUAL_DIGEST_MISSING');
  assert.equal(qcSealVerdict(shaA, 'nope').reason, 'QC_SEAL_MISSING');
});
