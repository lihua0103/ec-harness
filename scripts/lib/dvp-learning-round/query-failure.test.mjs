// AC3 回归：共享等待器 waitFormationTerminal 的查询失败受控失败契约。
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { waitFormationTerminal, findReviewStepRun, summarizeFormationFailure } from './formation.mjs';
import { runProject } from './project.mjs';

const SENTINEL = 'SECRET-SENTINEL-AC3-DO-NOT-LEAK';
const RUN_SENTINEL = 'AC3-PROJECT-SENTINEL-SHOULD-NOT-LEAK';

function scriptedClient(script, calls = []) {
  return {
    calls,
    client: {
      async getFormation() {
        const step = script.shift();
        calls.push(step);
        if (step?.throw) throw step.error;
        return step.response;
      },
    },
  };
}

const pendingView = { formationId: 'formation-ac3', steps: [{ stepId: 'lead', roleId: 'clinical.lead', state: 'PENDING' }] };
const doneView = { formationId: 'formation-ac3', steps: [{ stepId: 'lead', roleId: 'clinical.lead', state: 'DONE' }] };

test('未到截止连续5次查询失败：受控失败非超时，无旧view/steps，lastError固定码且不泄明文', async () => {
  const script = [
    { response: { status: 200, json: pendingView } },
    ...Array.from({ length: 5 }, () => ({ throw: true, error: new Error(`boom ${SENTINEL} HTTP 503`) })),
  ];
  const { client, calls } = scriptedClient(script);
  const result = await waitFormationTerminal({
    client, workId: 'w1', timeoutMs: 60_000, pollIntervalMs: 1, now: () => 1_000, sleep: async () => {},
  });
  assert.equal(result.timedOut, false);
  assert.equal(result.queryFailed, true);
  assert.equal(result.view, null);
  assert.deepEqual(result.failedSteps, []);
  assert.equal(result.lastError, 'FORMATION_QUERY_FAILED');
  assert.ok(!JSON.stringify(result).includes(SENTINEL), '结果不得回显底层错误明文');
  assert.ok(!JSON.stringify(result).includes('503'), '结果不得回显 HTTP 状态明文');
  assert.equal(calls.length, 6, '成功1次+失败5次即短路，不做额外查询');
  // QA E203：旧 view 不得触发下游——null view 下评审解析与失败汇总均不得给出可消费内容。
  assert.equal(findReviewStepRun(result.view), null);
});

test('4错后查询成功清零计数，最终到达终态不误判为查询失败', async () => {
  const script = [
    ...Array.from({ length: 4 }, () => ({ throw: true, error: new Error('x') })),
    { response: { status: 200, json: pendingView } },
    ...Array.from({ length: 4 }, () => ({ throw: true, error: new Error('x') })),
    { response: { status: 200, json: doneView } },
  ];
  const result = await waitFormationTerminal({
    client: scriptedClient(script).client, workId: 'w2', timeoutMs: 60_000, pollIntervalMs: 1,
    now: () => 1_000, sleep: async () => {},
  });
  assert.equal(result.timedOut, false);
  assert.notEqual(result.queryFailed, true);
  assert.deepEqual(result.view, doneView);
  assert.equal(result.lastError, null);
});

test('第5错已到截止：按真超时返回，不标受控失败', async () => {
  let clock = 0;
  const script = Array.from({ length: 5 }, () => ({ throw: true, error: new Error('x') }));
  const result = await waitFormationTerminal({
    client: scriptedClient(script).client, workId: 'w3', timeoutMs: 400, pollIntervalMs: 100,
    now: () => clock, sleep: async () => { clock += 100; },
  });
  assert.equal(result.timedOut, true);
  assert.notEqual(result.lastError, 'FORMATION_QUERY_FAILED');
});

test('真截止自然到期：超时口径不变', async () => {
  const result = await waitFormationTerminal({
    client: scriptedClient([{ throw: true, error: new Error('x') }]).client,
    workId: 'w4', timeoutMs: 0, pollIntervalMs: 1, now: () => 5_000, sleep: async () => {},
  });
  assert.equal(result.timedOut, true);
  assert.notEqual(result.queryFailed, true);
});

test('查询失败汇总工具不产生明文回显面', () => {
  assert.ok(!summarizeFormationFailure([]).includes(SENTINEL));
  assert.equal(findReviewStepRun(null), null);
});

// ---- AC3 直测真实 runProject（QA 要求：成功1次非终态 + 连续5次异常 → 真实 summary 口径）----

const withTempDir = async (fn) => {
  const dir = mkdtempSync(join(tmpdir(), 'ac3-learning-project-test-'));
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
    startFormation: async () => ({ status: 201, json: { ok: true, formationId: 'formation-ac3' } }),
    templateBySha: async () => ({ status: 200, json: { templateId: 'tpl-ac3' } }),
    registerTemplate: async () => ({ status: 201, json: { templateId: 'tpl-ac3' } }),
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

test('真实 runProject：成功1次非终态+连续5次查询异常 → FORMATION_QUERY_FAILED、PARTIAL、无超时误判、无评审消费、零明文', async () => {
  await withTempDir(async (dir) => {
    const projectDir = join(dir, 'P1');
    const baselineDir = join(projectDir, 'baseline', '4-Data Validation Plan');
    const workspaceDvp = join(projectDir, 'workspace', '4-DVP');
    mkdirSync(baselineDir, { recursive: true });
    mkdirSync(workspaceDvp, { recursive: true });
    writeFileSync(join(baselineDir, 'manual.xlsx'), 'base');
    writeFileSync(join(workspaceDvp, 'P1_DVP_R3_TemplateMatched.xlsx'), 'gen');
    const { client, calls } = scriptedProjectClient(pendingView);
    const logs = [];
    const result = await runProject({
      ctx: {
        root: dir, roundId: 'R3', timeoutMin: 240, topics: ['template'], client,
        pollIntervalMs: 1, env: { SCORING_RECEIPT_AUTHORITY: 'on' }, log: (line) => logs.push(line),
      },
      project: { dir: 'P1', shortName: 'P1', projectId: 'proj-1', workspaceId: 'ws-1', projectDir },
    });
    assert.equal(calls.getFormation, 6, '成功1次非终态+失败5次即短路，不做第7次查询');
    assert.equal(calls.getRun, 0, '查询失败后不得再消费任何 Run 详情');
    assert.ok(result.failureCodes.includes('FORMATION_QUERY_FAILED'), `实际 failureCodes=${JSON.stringify(result.failureCodes)}`);
    assert.ok(!result.failureCodes.includes('FORMATION_TIMEOUT'), '不得误判为超时');
    assert.ok(!result.failureCodes.includes('FORMATION_FAILED'), '不得误判为模型/队形失败');
    assert.equal(result.status, 'PARTIAL');
    assert.equal(result.formation, null, '旧 view 不得进入摘要');
    const text = `${JSON.stringify(result)}\n${logs.join('\n')}`;
    assert.ok(!text.includes('SENTINEL'), '摘要与日志不得回显底层错误明文');
    assert.ok(!text.includes('should-not-leak'), '摘要与日志不得回显哨兵明文');
  });
});
