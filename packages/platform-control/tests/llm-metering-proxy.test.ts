/** S6 本地模型计量代理：解析纯函数（SSE 分帧含跨块边界、message_start/message_delta 取值、
 *  缺 usage 帧宽容、非流式 JSON、追踪 ID 优先级、计量行白名单）与转发集成（路径与查询串
 *  改写、host 重写、响应逐块透传不攒包、上游连不上的兜底计量行、凭据与请求体内容不落盘）。
 *  全部走本机回环的假上游，不连网。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
// scripts/lib 下的 .mjs 模块没有 .d.mts 声明；strict tsc 下按仓库惯例用 @ts-expect-error 压制，
// 运行时由 tsx 直接加载。
// @ts-expect-error scripts/lib 下的 .mjs 模块无类型声明
import { createSseUsageCollector, extractJsonUsage, extractRequestModel, pickRequestId, buildMeterRecord } from '../../../scripts/lib/llm-metering-proxy/parser.mjs';
// @ts-expect-error scripts/lib 下的 .mjs 模块无类型声明
import { createProxyServer } from '../../../scripts/lib/llm-metering-proxy/forwarder.mjs';
// @ts-expect-error scripts/lib 下的 .mjs 模块无类型声明
import { createNdjsonRecorder } from '../../../scripts/lib/llm-metering-proxy/recorder.mjs';
// @ts-expect-error scripts/lib 下的 .mjs 模块无类型声明
import { makeTempDir } from '../../../scripts/lib/test-temp-dir.mjs';

type MeterRecord = Record<string, unknown>;

const listen = (server: http.Server) =>
  new Promise<number>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve((server.address() as net.AddressInfo).port));
  });
const close = (server: http.Server) =>
  new Promise<void>((resolve) => {
    server.closeIdleConnections?.();
    server.close(() => resolve());
  });
// 找一个当前空闲的端口：先绑定拿号再释放，用于「上游连不上」的用例。
const freePort = () =>
  new Promise<number>((resolve, reject) => {
    const probe = net.createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const port = (probe.address() as net.AddressInfo).port;
      probe.close(() => resolve(port));
    });
  });

type Upstream = { server: http.Server; port: number; seen: Array<{ url?: string; host?: string; apiKey?: string; connection?: string }> };
// 假上游：把收到的路径/host/凭据头记录进 seen 供断言「路径改写与头透传」。
const startUpstream = async (handler: (req: http.IncomingMessage, res: http.ServerResponse, body: string) => void): Promise<Upstream> => {
  const seen: Upstream['seen'] = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk: Buffer) => (body += chunk.toString('utf8')));
    req.on('end', () => {
      seen.push({ url: req.url, host: req.headers.host, apiKey: req.headers['x-api-key'] as string | undefined, connection: req.headers.connection });
      handler(req, res, body);
    });
  });
  const port = await listen(server);
  return { server, port, seen };
};

// 假上游的消息路由：非流式回 JSON（request-id 头），流式回 SSE（x-request-id 头，两帧之间隔 120ms）。
const messagesHandler = (req: http.IncomingMessage, res: http.ServerResponse, body: string): void => {
  if (body.includes('"stream":true')) {
    res.writeHead(200, { 'content-type': 'text/event-stream', 'x-request-id': 'req-stream-777' });
    res.write('event: message_start\ndata: {"type":"message_start","message":{"model":"glm-5.3-flash","usage":{"input_tokens":13}}}\n\n');
    setTimeout(() => {
      res.write('event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":6}}\n\n');
      res.end();
    }, 120);
    return;
  }
  res.writeHead(200, { 'content-type': 'application/json', 'request-id': 'req-json-555' });
  res.end(JSON.stringify({ id: 'msg-json', model: 'glm-5.3-flash', usage: { input_tokens: 13, output_tokens: 6 } }));
};

const startProxy = async (upstreamPort: number) => {
  const records: MeterRecord[] = [];
  const server = createProxyServer({ upstreamOrigin: `http://127.0.0.1:${upstreamPort}`, onRecord: (record: MeterRecord) => records.push(record) });
  const port = await listen(server);
  return { server, port, records };
};

const requestThrough = (port: number, options: { path: string; body: string; headers?: Record<string, string>; method?: string }) =>
  new Promise<{ status: number; headers: http.IncomingHttpHeaders; chunks: Buffer[]; chunkTimes: number[]; bodyText: string }>((resolve, reject) => {
    const req = http.request(
      { host: '127.0.0.1', port, path: options.path, method: options.method ?? 'POST', headers: options.headers },
      (res) => {
        const chunks: Buffer[] = [];
        const chunkTimes: number[] = [];
        const startedAt = Date.now();
        res.on('data', (chunk: Buffer) => {
          chunks.push(chunk);
          chunkTimes.push(Date.now() - startedAt);
        });
        res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, chunks, chunkTimes, bodyText: Buffer.concat(chunks).toString('utf8') }));
      },
    );
    req.once('error', reject);
    req.end(options.body);
  });

const waitForRecords = async (records: MeterRecord[], count: number): Promise<void> => {
  for (let i = 0; i < 200; i += 1) {
    if (records.length >= count) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`计量行未落齐：${records.length}/${count}`);
};

// ---------- 解析纯函数 ----------

test('计量解析：SSE 帧跨块边界分三次喂入，message_start/message_delta 取值正确', () => {
  const collector = createSseUsageCollector();
  const start = 'event: message_start\ndata: {"type":"message_start","message":{"model":"glm-5.3-flash","usage":{"input_tokens":21}}}\n\n';
  const delta = 'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":7}}\n\n';
  const all = start + delta;
  collector.feed(all.slice(0, 30)); // 第一帧的 data JSON 中间被切断
  collector.feed(all.slice(30, start.length + 25)); // 第一帧结尾 + 第二帧开头也被切断
  collector.feed(all.slice(start.length + 25));
  const result = collector.result();
  assert.equal(result.inputTokens, 21);
  assert.equal(result.outputTokens, 7);
  assert.equal(result.parseError, undefined);
});

test('计量解析：缺 usage 的帧（ping/message_stop）被宽容跳过，无 parseError', () => {
  const collector = createSseUsageCollector();
  collector.feed('event: ping\ndata: {"type":"ping"}\n\n');
  collector.feed('event: message_stop\ndata: {"type":"message_stop"}\n\n');
  const result = collector.result();
  assert.equal(result.inputTokens, null);
  assert.equal(result.outputTokens, null);
  assert.equal(result.parseError, undefined);
});

test('计量解析：data 非 JSON 记 parseError 但行不丢，其余帧取值不受影响', () => {
  const collector = createSseUsageCollector();
  collector.feed('data: {"type":"message_start","message":{"usage":{"input_tokens":3}}}\n\n');
  collector.feed('data: not-json\n\n');
  collector.feed('data: {"type":"message_delta","usage":{"output_tokens":2}}\n\n');
  const result = collector.result();
  assert.equal(result.inputTokens, 3);
  assert.equal(result.outputTokens, 2);
  assert.match(String(result.parseError), /非 JSON/);
});

test('计量解析：多个 message_delta 的 output_tokens 是累计值，取最后一个', () => {
  const collector = createSseUsageCollector();
  collector.feed('data: {"type":"message_delta","usage":{"output_tokens":4}}\n\n');
  collector.feed('data: {"type":"message_delta","usage":{"output_tokens":9}}\n\n');
  assert.equal(collector.result().outputTokens, 9);
});

test('计量解析：message_start 报 input_tokens=0 视为未上报，回退 message_delta 的真值（BigModel 实测行为）', () => {
  const collector = createSseUsageCollector();
  collector.feed('data: {"type":"message_start","message":{"usage":{"input_tokens":0}}}\n\n');
  collector.feed('data: {"type":"message_delta","usage":{"input_tokens":17,"output_tokens":16}}\n\n');
  const result = collector.result();
  assert.equal(result.inputTokens, 17);
  assert.equal(result.outputTokens, 16);
  assert.equal(result.parseError, undefined);
});

test('计量解析：非流式 JSON 取 usage；非 JSON 记 parseError；缺 usage 字段不算错误', () => {
  const usage = extractJsonUsage('{"id":"msg-1","model":"glm-5.3-flash","usage":{"input_tokens":12,"output_tokens":5}}');
  assert.equal(usage.inputTokens, 12);
  assert.equal(usage.outputTokens, 5);
  assert.equal(usage.parseError, undefined);
  const broken = extractJsonUsage('<html>gateway error</html>');
  assert.equal(broken.inputTokens, null);
  assert.equal(broken.outputTokens, null);
  assert.match(String(broken.parseError), /非 JSON/);
  const noUsage = extractJsonUsage('{"id":"msg-2"}');
  assert.equal(noUsage.parseError, undefined);
  assert.equal(noUsage.inputTokens, null);
});

test('计量解析：请求体 model 与追踪 ID 优先级（x-request-id > request-id > x-trace-id）', () => {
  assert.equal(extractRequestModel('{"model":"glm-5.3-flash","messages":[]}'), 'glm-5.3-flash');
  assert.equal(extractRequestModel('not json'), null);
  assert.equal(extractRequestModel('{"messages":[]}'), null);
  assert.deepEqual(pickRequestId({ 'x-request-id': 'a', 'request-id': 'b', 'x-trace-id': 'c' }), { requestId: 'a', requestIdSource: 'x-request-id' });
  assert.deepEqual(pickRequestId({ 'x-trace-id': 'c' }), { requestId: 'c', requestIdSource: 'x-trace-id' });
  assert.deepEqual(pickRequestId({ 'content-type': 'application/json' }), { requestId: null, requestIdSource: null });
});

test('计量安全：计量行只含白名单字段，error/parseError 有值才出现', () => {
  const record = buildMeterRecord({
    at: '2026-12-13T00:00:00.000Z', method: 'POST', path: '/api/anthropic/v1/messages', model: 'glm-5.3-flash', status: 200,
    durationMs: 12, requestId: 'req-1', requestIdSource: 'x-request-id', inputTokens: 3, outputTokens: 4, stream: false,
  });
  assert.deepEqual(
    Object.keys(record).sort(),
    ['at', 'durationMs', 'inputTokens', 'method', 'model', 'outputTokens', 'path', 'requestId', 'requestIdSource', 'status', 'stream'],
  );
  assert.equal(JSON.stringify(record).includes('x-api-key'), false);
  const failed = buildMeterRecord({
    at: '2026-12-13T00:00:01.000Z', method: 'POST', path: '/p', model: null, status: null, durationMs: 1,
    requestId: null, requestIdSource: null, inputTokens: null, outputTokens: null, stream: false, error: 'ECONNREFUSED',
  });
  assert.equal(failed.error, 'ECONNREFUSED');
  assert.equal('parseError' in failed, false);
});

// ---------- 转发集成（本机回环假上游） ----------

test('计量集成：非流式请求原样转发、响应体原样返回，计量行字段齐全且不含凭据', async () => {
  const upstream = await startUpstream(messagesHandler);
  const proxy = await startProxy(upstream.port);
  try {
    const response = await requestThrough(proxy.port, {
      path: '/api/anthropic/v1/messages',
      headers: { 'content-type': 'application/json', 'x-api-key': 'sk-secret-metering-test', 'anthropic-version': '2023-06-01' },
      body: '{"model":"glm-5.3-flash","max_tokens":16,"stream":false,"messages":[{"role":"user","content":"回复一个字：好"}]}',
    });
    assert.equal(response.status, 200);
    assert.equal(response.headers['request-id'], 'req-json-555');
    assert.equal(JSON.parse(response.bodyText).usage.input_tokens, 13);
    await waitForRecords(proxy.records, 1);
    const record = proxy.records[0];
    assert.equal(record.status, 200);
    assert.equal(record.model, 'glm-5.3-flash');
    assert.equal(record.stream, false);
    assert.equal(record.inputTokens, 13);
    assert.equal(record.outputTokens, 6);
    assert.equal(record.requestId, 'req-json-555');
    assert.equal(record.requestIdSource, 'request-id');
    assert.equal(typeof record.durationMs, 'number');
    // 凭据头的值与请求体内容都不得进入计量行。
    const serialized = JSON.stringify(record);
    assert.equal(serialized.includes('sk-secret-metering-test'), false);
    assert.equal(serialized.includes('回复一个字'), false);
  } finally {
    await close(proxy.server);
    await close(upstream.server);
  }
});

test('计量集成：流式响应逐块透传不攒包，计量行取 SSE 用量与 x-request-id', async () => {
  const upstream = await startUpstream(messagesHandler);
  const proxy = await startProxy(upstream.port);
  try {
    const response = await requestThrough(proxy.port, {
      path: '/api/anthropic/v1/messages',
      headers: { 'content-type': 'application/json' },
      body: '{"model":"glm-5.3-flash","max_tokens":16,"stream":true,"messages":[]}',
    });
    assert.equal(response.status, 200);
    assert.equal(response.headers['content-type'], 'text/event-stream');
    // 两个 SSE 帧相隔 120ms 到达：客户端必须先收到第一帧、等间隔后才收到第二帧（攒包会合成一块）。
    assert.ok(response.chunks.length >= 2, `期望逐块到达，实际 ${response.chunks.length} 块`);
    assert.ok(response.chunkTimes[response.chunkTimes.length - 1] - response.chunkTimes[0] >= 60, '两帧之间没有间隔，疑似攒包');
    assert.ok(response.chunks[0].toString('utf8').includes('message_start'));
    await waitForRecords(proxy.records, 1);
    const record = proxy.records[0];
    assert.equal(record.stream, true);
    assert.equal(record.inputTokens, 13);
    assert.equal(record.outputTokens, 6);
    assert.equal(record.requestId, 'req-stream-777');
    assert.equal(record.requestIdSource, 'x-request-id');
  } finally {
    await close(proxy.server);
    await close(upstream.server);
  }
});

test('计量集成：--upstream 只替换 scheme/host/port，路径与查询串原样、凭据头原样、逐跳头不透传', async () => {
  const upstream = await startUpstream(messagesHandler);
  const proxy = await startProxy(upstream.port);
  try {
    const response = await requestThrough(proxy.port, {
      path: '/api/anthropic/v1/messages?beta=true',
      headers: { 'content-type': 'application/json', 'x-api-key': 'sk-rewrite-test', connection: 'close' },
      body: '{"model":"glm-5.3-flash","max_tokens":16,"stream":false,"messages":[]}',
    });
    assert.equal(response.status, 200);
    assert.equal(upstream.seen[0].url, '/api/anthropic/v1/messages?beta=true');
    assert.equal(upstream.seen[0].host, `127.0.0.1:${upstream.port}`); // host 已重写为上游
    assert.equal(upstream.seen[0].apiKey, 'sk-rewrite-test'); // 凭据头原样透传
    assert.notEqual(upstream.seen[0].connection, 'close'); // 平台的逐跳头被丢弃
    await waitForRecords(proxy.records, 1);
    assert.equal(proxy.records[0].path, '/api/anthropic/v1/messages?beta=true');
  } finally {
    await close(proxy.server);
    await close(upstream.server);
  }
});

test('计量集成：上游连不上也落一行计量（status:null、error:错误码），给平台 502 兜底', async () => {
  const port = await freePort();
  const proxy = await startProxy(port);
  try {
    const response = await requestThrough(proxy.port, {
      path: '/api/anthropic/v1/messages',
      headers: { 'content-type': 'application/json' },
      body: '{"model":"glm-5.3-flash","max_tokens":16,"stream":false,"messages":[]}',
    });
    assert.equal(response.status, 502);
    assert.equal(JSON.parse(response.bodyText).error.type, 'upstream_connection_failed');
    await waitForRecords(proxy.records, 1);
    const record = proxy.records[0];
    assert.equal(record.status, null);
    assert.equal(record.error, 'ECONNREFUSED');
    assert.equal(record.model, 'glm-5.3-flash');
    assert.equal(record.inputTokens, null);
    assert.equal(record.outputTokens, null);
  } finally {
    await close(proxy.server);
  }
});

test('计量落盘：NDJSON 一行一记录，close 后文件完整可读', async (t) => {
  const file = join(makeTempDir(t, 'llm-metering-'), 'meter.ndjson');
  const recorder = createNdjsonRecorder(file);
  recorder.write(
    buildMeterRecord({
      at: '2026-12-13T00:00:00.000Z', method: 'POST', path: '/api/anthropic/v1/messages', model: 'glm-5.3-flash', status: 200,
      durationMs: 5, requestId: 'req-1', requestIdSource: 'x-request-id', inputTokens: 3, outputTokens: 4, stream: false,
    }),
  );
  recorder.write(
    buildMeterRecord({
      at: '2026-12-13T00:00:01.000Z', method: 'POST', path: '/api/anthropic/v1/messages', model: null, status: null,
      durationMs: 1, requestId: null, requestIdSource: null, inputTokens: null, outputTokens: null, stream: false, error: 'ECONNREFUSED',
    }),
  );
  await recorder.close();
  const lines = readFileSync(file, 'utf8').trim().split('\n');
  assert.equal(lines.length, 2);
  const [first, second] = lines.map((line) => JSON.parse(line));
  assert.equal(first.inputTokens, 3);
  assert.equal(first.outputTokens, 4);
  assert.equal(second.status, null);
  assert.equal(second.error, 'ECONNREFUSED');
});
