// AC3 回归：TRN 双等待器查询失败受控失败契约（run-live 不动，等待器本地轮询）。
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { waitFormationTerminal, waitPlainRunTerminal } from './formation-wait.mjs';

const SENTINEL = 'SECRET-SENTINEL-AC3-TRN';

function scriptedApi(script) {
  const calls = [];
  return {
    calls,
    api: {
      async request(method, path) {
        const step = script.shift();
        calls.push(`${method} ${path}`);
        if (!step) throw new Error('must-not-be-called');
        if (step?.throw) throw step.error;
        return step.response;
      },
    },
  };
}

const pendingView = { steps: [{ stepId: 's1', roleId: 'r1', state: 'PENDING' }] };
const runningRun = { status: 200, json: { snapshot: { state: 'RUNNING' } } };
const succeededRun = { status: 200, json: { snapshot: { state: 'SUCCEEDED' } } };

test('TRN 队形等待器：未到截止5次查询失败受控失败，无旧view/steps，立即短路', async () => {
  const script = [
    { response: { status: 200, json: pendingView } },
    ...Array.from({ length: 5 }, () => ({ throw: true, error: new Error(`boom ${SENTINEL} 503`) })),
    { throw: true, error: new Error('must-not-be-called') },
  ];
  const { api, calls } = scriptedApi(script);
  const result = await waitFormationTerminal(api, 'w1', { timeoutMs: 60_000, intervalMs: 1, onPoll: () => {} });
  assert.equal(result.timedOut, false);
  assert.equal(result.queryFailed, true);
  assert.equal(result.view, null);
  assert.deepEqual(result.steps, []);
  assert.equal(result.lastError, 'FORMATION_QUERY_FAILED');
  assert.ok(!JSON.stringify(result).includes(SENTINEL));
  assert.equal(calls.length, 6, '成功1次+失败5次即短路，不做额外查询');
});

test('TRN 队形等待器：4错后成功清零，全部步骤终态正常返回', async () => {
  const doneView = { steps: [{ stepId: 's1', roleId: 'r1', state: 'DONE' }] };
  const script = [
    ...Array.from({ length: 4 }, () => ({ throw: true, error: new Error('x') })),
    { response: { status: 200, json: pendingView } },
    { response: { status: 200, json: doneView } },
  ];
  const result = await waitFormationTerminal(scriptedApi(script).api, 'w2', { timeoutMs: 60_000, intervalMs: 1 });
  assert.equal(result.timedOut, false);
  assert.notEqual(result.queryFailed, true);
  assert.deepEqual(result.view, doneView);
  assert.equal(result.steps[0].state, 'DONE');
});

test('TRN 队形等待器：截止到期按超时（queryFailed 为假）', async () => {
  const result = await waitFormationTerminal(
    scriptedApi([{ throw: true, error: new Error('x') }]).api,
    'w3', { timeoutMs: 0, intervalMs: 1 },
  );
  assert.equal(result.timedOut, true);
  assert.notEqual(result.queryFailed, true);
});

test('TRN 队形等待器：200 空体/非 JSON 计入查询失败且不得清零，连续5次受控失败', async () => {
  for (const badBody of [null, undefined, 'not-json', 123]) {
    const script = [
      ...Array.from({ length: 5 }, () => ({ response: { status: 200, json: badBody } })),
      { throw: true, error: new Error('must-not-be-called') },
    ];
    const { api, calls } = scriptedApi(script);
    const result = await waitFormationTerminal(api, 'w-bad', { timeoutMs: 60_000, intervalMs: 1, onPoll: () => {} });
    assert.equal(result.timedOut, false, `body=${String(badBody)}`);
    assert.equal(result.queryFailed, true, `body=${String(badBody)}`);
    assert.equal(result.view, null);
    assert.deepEqual(result.steps, []);
    assert.equal(result.lastError, 'FORMATION_QUERY_FAILED');
    assert.equal(calls.length, 5, `空体/非JSON 不得清零失败计数（body=${String(badBody)}）`);
  }
  // 4错 + 1次200空体 + 合法终态：空体不得把计数清零，第5次即受控失败、不再查询。
  const doneView = { steps: [{ stepId: 's1', roleId: 'r1', state: 'DONE' }] };
  const script = [
    ...Array.from({ length: 4 }, () => ({ throw: true, error: new Error('x') })),
    { response: { status: 200, json: null } },
    { response: { status: 200, json: doneView } },
  ];
  const { api, calls } = scriptedApi(script);
  const result = await waitFormationTerminal(api, 'w-bad-2', { timeoutMs: 60_000, intervalMs: 1, onPoll: () => {} });
  assert.equal(result.queryFailed, true);
  assert.equal(result.view, null);
  assert.equal(calls.length, 5);
});

test('TRN plain-run 等待器：200 空体/非 JSON 计入查询失败且不得清零，连续5次受控失败', async () => {
  for (const badBody of [null, undefined, 'not-json', 123]) {
    const script = [
      ...Array.from({ length: 5 }, () => ({ response: { status: 200, json: badBody } })),
      { throw: true, error: new Error('must-not-be-called') },
    ];
    const { api, calls } = scriptedApi(script);
    const result = await waitPlainRunTerminal(api, 'run-bad', { timeoutMs: 60_000, intervalMs: 1 });
    assert.equal(result.ok, false, `body=${String(badBody)}`);
    assert.equal(result.queryFailed, true, `body=${String(badBody)}`);
    assert.equal(result.lastError, 'FORMATION_QUERY_FAILED');
    assert.equal(calls.length, 5, `空体/非JSON 不得清零失败计数（body=${String(badBody)}）`);
  }
  // 4错 + 1次200空体 + 合法终态：空体不得清零，第5次即受控失败、不再查询。
  const script = [
    ...Array.from({ length: 4 }, () => ({ throw: true, error: new Error('x') })),
    { response: { status: 200, json: null } },
    { response: succeededRun },
  ];
  const { api, calls } = scriptedApi(script);
  const result = await waitPlainRunTerminal(api, 'run-bad-2', { timeoutMs: 60_000, intervalMs: 1 });
  assert.equal(result.ok, false);
  assert.equal(result.queryFailed, true);
  assert.equal(calls.length, 5);
});

test('TRN plain-run 等待器：未到截止5次查询异常受控失败，早于截止短路不干等', async () => {
  const script = [
    ...Array.from({ length: 5 }, () => ({ throw: true, error: new Error(`boom ${SENTINEL}`) })),
    { throw: true, error: new Error('must-not-be-called') },
  ];
  const { api, calls } = scriptedApi(script);
  const startedAt = Date.now();
  const result = await waitPlainRunTerminal(api, 'run-1', { timeoutMs: 60_000, intervalMs: 1 });
  assert.ok(Date.now() - startedAt < 30_000, '受控失败必须早于截止返回，不得干等到超时');
  assert.equal(result.ok, false);
  assert.equal(result.queryFailed, true);
  assert.deepEqual(result.states, []);
  assert.equal(result.lastError, 'FORMATION_QUERY_FAILED');
  assert.ok(!JSON.stringify(result).includes(SENTINEL));
  assert.equal(calls.length, 5, '失败5次即短路，不做额外查询');
});

test('TRN plain-run 等待器：HTTP 5xx 同样计入查询失败', async () => {
  const script = [
    ...Array.from({ length: 5 }, () => ({ response: { status: 503, json: null } })),
    { throw: true, error: new Error('must-not-be-called') },
  ];
  const result = await waitPlainRunTerminal(scriptedApi(script).api, 'run-2', { timeoutMs: 60_000, intervalMs: 1 });
  assert.equal(result.ok, false);
  assert.equal(result.queryFailed, true);
  assert.equal(result.lastError, 'FORMATION_QUERY_FAILED');
});

test('TRN plain-run 等待器：4错后查询成功清零，到 SUCCEEDED 终态 ok', async () => {
  const script = [
    ...Array.from({ length: 4 }, () => ({ throw: true, error: new Error('x') })),
    { response: runningRun },
    ...Array.from({ length: 4 }, () => ({ throw: true, error: new Error('x') })),
    { response: succeededRun },
  ];
  const result = await waitPlainRunTerminal(scriptedApi(script).api, 'run-3', { timeoutMs: 60_000, intervalMs: 1 });
  assert.equal(result.ok, true);
  assert.notEqual(result.queryFailed, true);
  assert.deepEqual(result.states, ['RUNNING', 'SUCCEEDED']);
});

test('TRN plain-run 等待器：截止到期按超时口径不变', async () => {
  const result = await waitPlainRunTerminal(
    scriptedApi([{ response: runningRun }]).api, 'run-4', { timeoutMs: 0, intervalMs: 1 },
  );
  assert.equal(result.last, null);
  assert.equal(result.ok, false);
  assert.notEqual(result.queryFailed, true);
});
