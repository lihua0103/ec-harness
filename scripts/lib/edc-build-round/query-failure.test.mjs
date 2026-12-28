// AC3 回归：EDC build 链依赖的共享等待器查询失败契约与下游 null-view 安全；含真实 runProject 直测。
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { waitFormationTerminal, findReviewStepRun, summarizeFormationFailure } from '../dvp-learning-round/formation.mjs';
import { pickFormationRunId } from './formation.mjs';
import { edcBuildLibPath } from './engine.mjs';
import { runProject } from './project.mjs';

const SENTINEL = 'SECRET-SENTINEL-AC3-EDC-BUILD';
const RUN_SENTINEL = 'AC3-PROJECT-SENTINEL-SHOULD-NOT-LEAK';

function scriptedClient(script) {
  return {
    async getFormation() {
      const step = script.shift();
      if (step?.throw) throw step.error;
      return step.response;
    },
  };
}

const pendingView = { steps: [{ stepId: 'lead', roleId: 'clinical.lead', state: 'PENDING' }] };

test('EDC build：5次查询失败受控失败，无旧view、固定码、不泄明文、立即短路', async () => {
  const script = [
    { response: { status: 200, json: pendingView } },
    ...Array.from({ length: 5 }, () => ({ throw: true, error: new Error(`boom ${SENTINEL}`) })),
    { throw: true, error: new Error('must-not-be-called') },
  ];
  const result = await waitFormationTerminal({
    client: scriptedClient(script), workId: 'w', timeoutMs: 60_000, pollIntervalMs: 1,
    now: () => 1_000, sleep: async () => {},
  });
  assert.equal(result.timedOut, false);
  assert.equal(result.queryFailed, true);
  assert.equal(result.view, null);
  assert.equal(result.lastError, 'FORMATION_QUERY_FAILED');
  assert.ok(!JSON.stringify(result).includes(SENTINEL));
  // QA E203：null view 下不产生可消费 runId/评审入口。
  assert.equal(pickFormationRunId(result.view), null);
  assert.equal(findReviewStepRun(result.view), null);
});

test('EDC build：4错后查询成功清零，到达终态正常返回', async () => {
  const doneView = { steps: [{ stepId: 'lead', state: 'DONE' }] };
  const script = [
    ...Array.from({ length: 4 }, () => ({ throw: true, error: new Error('x') })),
    { response: { status: 200, json: pendingView } },
    { response: { status: 200, json: doneView } },
  ];
  const result = await waitFormationTerminal({
    client: scriptedClient(script), workId: 'w', timeoutMs: 60_000, pollIntervalMs: 1,
    now: () => 1_000, sleep: async () => {},
  });
  assert.equal(result.timedOut, false);
  assert.notEqual(result.queryFailed, true);
  assert.deepEqual(result.view, doneView);
});

test('EDC build：第5错已到截止按超时，口径不变', async () => {
  let clock = 0;
  const script = Array.from({ length: 5 }, () => ({ throw: true, error: new Error('x') }));
  const result = await waitFormationTerminal({
    client: scriptedClient(script), workId: 'w', timeoutMs: 400, pollIntervalMs: 100,
    now: () => clock, sleep: async () => { clock += 100; },
  });
  assert.equal(result.timedOut, true);
  assert.notEqual(result.lastError, 'FORMATION_QUERY_FAILED');
  assert.ok(!summarizeFormationFailure(result.failedSteps ?? []).includes(SENTINEL));
});

// ---- AC3 直测真实 runProject（QA 要求：成功1次非终态 + 连续5次异常 → 真实 summary 口径）----

const withTempDir = async (fn) => {
  const dir = mkdtempSync(join(tmpdir(), 'ac3-edc-build-project-test-'));
  try {
    return await fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
};

function scriptedProjectClient(firstView) {
  const calls = { getFormation: 0, getRun: 0 };
  const client = {
    listProjectWorkspaces: async () => ({ status: 200, json: { items: [] } }),
    registerProjectWorkspace: async (projectId) => ({ status: 201, json: { workspaceId: `ws-${projectId}` } }),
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

test('真实 runProject：成功1次非终态+连续5次查询异常 → FORMATION_QUERY_FAILED、PARTIAL、不触发 importer 评分、零明文', async () => {
  await withTempDir(async (dir) => {
    mkdirSync(join(dir, 'plugins', 'edc-build', 'lib'), { recursive: true });
    writeFileSync(edcBuildLibPath(dir), '// synthetic lib entry\n');
    const projectDir = join(dir, 'P1');
    for (const [rel, file] of [
      ['workspace/1-Protocal', 'protocol.docx'],
      ['workspace/2-ALS', 'manual.xls'],
      ['workspace/3-CRF', 'crf.pdf'],
    ]) {
      mkdirSync(join(projectDir, rel), { recursive: true });
      writeFileSync(join(projectDir, rel, file), 'seed');
    }
    const draftDir = join(projectDir, 'workspace-edc', '4-EDC-BUILD', 'edc-build');
    mkdirSync(draftDir, { recursive: true });
    writeFileSync(join(draftDir, 'E1-draft.xml'), '<workbook/>');
    const { client, calls } = scriptedProjectClient(pendingView);
    const logs = [];
    let importerCalls = 0;
    const summary = await runProject({
      ctx: {
        root: dir, roundId: 'E1', timeoutMin: 1, pollIntervalMs: 1, client, env: {},
        now: () => 1_000, sleep: async () => {},
        importer: async () => {
          importerCalls += 1;
          throw new Error('must-not-be-called');
        },
        log: (line) => logs.push(line),
      },
      project: { dir: 'P1', shortName: 'P1', projectId: 'proj-1', workspaceId: 'ws-1', projectDir },
    });
    assert.equal(calls.getFormation, 6, '成功1次非终态+失败5次即短路，不做第7次查询');
    assert.equal(importerCalls, 0, '查询失败后不得触发对照引擎/评分');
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
