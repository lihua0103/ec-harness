/** 计量导入工具（仓库根 scripts/llm-metering-import.mjs）的单元测试：
 *  A. 同样输入两次聚合 reportId 相同，不同 requestIds 得不同 reportId；
 *  B. token 为 null 的记录使该模型组 PARTIAL 且不计入 token 合计；
 *  C. 时间窗过滤与坏行计数；
 *  D. 命令行缺 --work 退出码 2；
 *  E. submitReports 对 201 / 200 / 409 / 500 的归类（假 fetchImpl，不发网络）。
 *  全部合成数据/临时目录，不读真实项目数据。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

// 导入工具是仓库根 scripts/ 下的零依赖 .mjs；包 tsconfig 未开 allowJs，
// 用运行期说明符动态 import（不参与类型解析），类型在下面逐个断言。
const scriptsRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'scripts');
const importToolModule = async (relative: string): Promise<unknown> =>
  import(pathToFileURL(join(scriptsRoot, relative)).href);

const { readNdjsonRecords } = (await importToolModule('lib/llm-metering-import/read-ndjson.mjs')) as {
  readNdjsonRecords(filePath: string, window?: { from?: string; to?: string }): {
    records: Array<Record<string, unknown>>;
    totalLines: number;
    skippedMalformed: number;
    skippedOutOfWindow: number;
  };
};
const { aggregateMeteringRecords } = (await importToolModule('lib/llm-metering-import/aggregate.mjs')) as {
  aggregateMeteringRecords(records: Array<Record<string, unknown>>, options?: { source?: string; roleId?: string }): Array<{
    reportId: string;
    runId: unknown;
    source: string;
    roleId: string;
    modelId: string;
    modelVersion: unknown;
    completeness: string;
    payload: { metrics: { tokens: { input: number; output: number }; serviceMs: number; failures: number } };
    requestIds: string[];
  }>;
};
const { submitReports } = (await importToolModule('lib/llm-metering-import/submit.mjs')) as {
  submitReports(options: {
    baseUrl: string;
    workId: string;
    runId?: string;
    roleId?: string;
    reports: Array<Record<string, unknown>>;
    fetchImpl?: (url: string, init?: { method?: string; headers?: Record<string, string>; body?: string }) => Promise<{ status: number; text(): Promise<string> }>;
  }): Promise<{
    results: Array<{ reportId: string; outcome: string; status?: number; body?: string }>;
    counts: { inserted: number; same: number; conflict: number; error: number };
  }>;
};

const record = (patch: Record<string, unknown> = {}): Record<string, unknown> => ({
  at: '2026-12-13T04:09:08.376Z',
  method: 'POST',
  path: '/api/anthropic/v1/messages',
  model: 'synthetic-model',
  status: 200,
  durationMs: 900,
  requestId: 'req-1',
  requestIdSource: 'x-request-id',
  inputTokens: 17,
  outputTokens: 16,
  stream: false,
  ...patch,
});

test('同样输入两次聚合 reportId 相同；requestIds 不同则不同', () => {
  const first = aggregateMeteringRecords([record(), record({ requestId: 'req-2' })]);
  const second = aggregateMeteringRecords([record(), record({ requestId: 'req-2' })]);
  assert.equal(first.length, 1);
  assert.match(first[0].reportId, /^meter-[0-9a-f]{16}$/);
  assert.equal(first[0].reportId, second[0].reportId);
  const other = aggregateMeteringRecords([record(), record({ requestId: 'req-3' })]);
  assert.notEqual(other[0].reportId, first[0].reportId);
});

test('token 为 null 的记录使该模型组 PARTIAL 且不计入 token 合计', () => {
  const aggregated = aggregateMeteringRecords([
    record({ requestId: 'req-1' }),
    record({ requestId: 'req-2', inputTokens: null, outputTokens: 5 }),
  ]);
  assert.equal(aggregated.length, 1);
  assert.equal(aggregated[0].completeness, 'PARTIAL');
  // 只有非 null 的那条计入合计。
  assert.equal(aggregated[0].payload.metrics.tokens.input, 17);
  assert.equal(aggregated[0].payload.metrics.tokens.output, 16);
});

test('聚合给出来源、角色缺省、serviceMs 平均与 failures 计数', () => {
  const aggregated = aggregateMeteringRecords(
    [record({ requestId: 'req-1', status: 500 }), record({ requestId: 'req-2', durationMs: 1100 })],
    { source: 'my-metering' },
  );
  assert.equal(aggregated[0].source, 'my-metering');
  assert.equal(aggregated[0].roleId, 'unattributed');
  assert.equal(aggregated[0].runId, null);
  assert.equal(aggregated[0].modelVersion, null);
  assert.equal(aggregated[0].payload.metrics.serviceMs, 1000);
  assert.equal(aggregated[0].payload.metrics.failures, 1);
  assert.deepEqual(aggregated[0].requestIds, ['req-1', 'req-2']);
});

test('时间窗过滤与坏行计数', async () => {
  const root = await mkdtemp(join(tmpdir(), 'metering-import-'));
  try {
    const filePath = join(root, 'metering.ndjson');
    const lines = [
      JSON.stringify(record({ at: '2026-12-13T04:00:00.000Z', requestId: 'req-in-1' })),
      'not-json-at-all',
      JSON.stringify({ method: 'POST' }),
      JSON.stringify(record({ at: '2026-12-13T05:00:00.000Z', requestId: 'req-in-2' })),
      JSON.stringify(record({ at: '2026-12-13T06:00:00.000Z', requestId: 'req-late' })),
    ];
    await writeFile(filePath, `${lines.join('\n')}\n`, 'utf8');
    const read = readNdjsonRecords(filePath, {
      from: '2026-12-13T04:00:00.000Z',
      to: '2026-12-13T05:00:00.000Z',
    });
    // 闭区间：两端边界都算窗内。
    assert.deepEqual(
      read.records.map((item) => item.requestId),
      ['req-in-1', 'req-in-2'],
    );
    assert.equal(read.totalLines, 5);
    assert.equal(read.skippedMalformed, 2);
    assert.equal(read.skippedOutOfWindow, 1);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('命令行缺 --work 退出码 2 且给出归因提示', async () => {
  const root = await mkdtemp(join(tmpdir(), 'metering-import-cli-'));
  try {
    const filePath = join(root, 'metering.ndjson');
    await writeFile(filePath, `${JSON.stringify(record())}\n`, 'utf8');
    const cliPath = join(scriptsRoot, 'llm-metering-import.mjs');
    const missingWork = spawnSync(process.execPath, [cliPath, '--ndjson', filePath, '--base-url', 'http://127.0.0.1:1'], { encoding: 'utf8' });
    assert.equal(missingWork.status, 2);
    assert.ok(missingWork.stderr.includes('归因必须显式给出：--work'));
    const remoteBase = spawnSync(process.execPath, [cliPath, '--ndjson', filePath, '--base-url', 'http://10.0.0.5:8787', '--work', 'work-1'], { encoding: 'utf8' });
    assert.equal(remoteBase.status, 2);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('submitReports 对 201 / 200 / 409 / 500 归类，请求体不带 requestIds', async () => {
  // 四条上报各给一种结果：201 / 200 / 409 / 500。reportId 是内容摘要，四条需彼此不同。
  const four = [
    ...aggregateMeteringRecords([record({ requestId: 'req-1' })]),
    ...aggregateMeteringRecords([record({ requestId: 'req-2' })]),
    ...aggregateMeteringRecords([record({ requestId: 'req-3' })]),
    ...aggregateMeteringRecords([record({ requestId: 'req-4' })]),
  ];
  const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
  const { results, counts } = await submitReports({
    baseUrl: 'http://127.0.0.1:8787',
    workId: 'work-1',
    runId: 'run-1',
    roleId: 'clinical.dm',
    reports: four,
    fetchImpl: async (url: string, init?: { body?: string }) => {
      const body = JSON.parse(init?.body ?? '{}') as Record<string, unknown>;
      calls.push({ url, body });
      const report = four.find((item) => item.reportId === body.reportId);
      const status = report === four[0] ? 201 : report === four[1] ? 200 : report === four[2] ? 409 : 500;
      return { status, text: async () => `body-${status}` };
    },
  });
  assert.deepEqual(counts, { inserted: 1, same: 1, conflict: 1, error: 1 });
  assert.deepEqual(results.map((item) => item.outcome), ['inserted', 'same', 'conflict', 'error']);
  assert.equal(results[3].status, 500);
  assert.ok(String(results[3].body).includes('body-500'));
  // 每条都 POST 到控制面的上报端点；请求体不带 requestIds，显式 runId / roleId 覆盖归集缺省。
  assert.equal(calls.length, 4);
  for (const [index, call] of calls.entries()) {
    assert.equal(call.url, 'http://127.0.0.1:8787/api/usage/works/work-1/reports');
    assert.equal('requestIds' in call.body, false, `case ${index}`);
    assert.equal(call.body.runId, 'run-1');
    assert.equal(call.body.roleId, 'clinical.dm');
    assert.equal(call.body.reportId, four[index].reportId);
  }
});
