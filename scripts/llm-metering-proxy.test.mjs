// 计量代理定向测试：S-01 请求体全量转发（计量旁路截断不影响转发）与 S-08 落盘流写失败降级。
// 只用 127.0.0.1 回环临时端口，不落任何凭据。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { chmodSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createProxyServer } from './lib/llm-metering-proxy/forwarder.mjs';
import { createNdjsonRecorder } from './lib/llm-metering-proxy/recorder.mjs';

const listen = (server) => new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
const close = (server) => new Promise((resolve) => server.close(resolve));
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
// 轮询等待异步事件（断开传播、计量落盘），避免固定 sleep 造成的抖动与拖慢。
const waitFor = (fn, ms = 2000) => new Promise((resolve) => {
  const deadline = Date.now() + ms;
  const tick = () => { if (fn() || Date.now() >= deadline) return resolve(fn()); setTimeout(tick, 25); };
  tick();
});

test('S-01：正常请求全量转发且计量记录照写', async () => {
  const records = [];
  const received = [];
  const upstream = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      const body = Buffer.concat(chunks);
      received.push({ length: body.length, contentLength: Number(req.headers['content-length']) });
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ usage: { input_tokens: 3, output_tokens: 4 } }));
    });
  });
  const upstreamPort = await listen(upstream);
  const server = createProxyServer({ upstreamOrigin: `http://127.0.0.1:${upstreamPort}`, onRecord: (r) => records.push(r) });
  const proxyPort = await listen(server);
  try {
    const body = JSON.stringify({ model: 'test/model-a', prompt: '你好' });
    const response = await fetch(`http://127.0.0.1:${proxyPort}/api/anthropic/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body,
    });
    assert.equal(response.status, 200);
    await response.text();
    assert.equal(received[0].length, Buffer.byteLength(body), '上游应收到完整请求体');
    assert.equal(received[0].contentLength, Buffer.byteLength(body), 'content-length 与请求体一致');
    await sleep(20);
    assert.equal(records.length, 1, '恰好一条计量记录');
    assert.equal(records[0].model, 'test/model-a');
    assert.equal(records[0].status, 200);
    assert.equal(records[0].inputTokens, 3);
  } finally {
    await close(server);
    await close(upstream);
  }
});

test('S-01：超过 2MB 的请求体全量转发，不因计量截断而变短', async () => {
  const records = [];
  const received = [];
  const upstream = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      const body = Buffer.concat(chunks);
      received.push({ length: body.length, contentLength: Number(req.headers['content-length']) });
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ usage: { input_tokens: 1, output_tokens: 1 } }));
    });
  });
  const upstreamPort = await listen(upstream);
  const server = createProxyServer({ upstreamOrigin: `http://127.0.0.1:${upstreamPort}`, onRecord: (r) => records.push(r) });
  const proxyPort = await listen(server);
  try {
    const body = JSON.stringify({ model: 'test/model-a', padding: 'x'.repeat(3 * 1024 * 1024) });
    const total = Buffer.byteLength(body);
    const response = await fetch(`http://127.0.0.1:${proxyPort}/api/anthropic/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body,
    });
    assert.equal(response.status, 200);
    await response.text();
    assert.equal(received[0].length, total, '上游收到的请求体必须完整（>2MB 不截断）');
    assert.equal(received[0].contentLength, total, '转发的 content-length 保持正确');
    await sleep(20);
    assert.equal(records.length, 1, '计量行仍恰好一条');
  } finally {
    await close(server);
    await close(upstream);
  }
});

test('S-08：落盘流打开失败（只读文件）时降级停止记录，进程不崩、write 不抛', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'meter-recorder-'));
  const file = join(dir, 'meter.ndjson');
  try {
    // 常规路径回归：写入一条并完整落盘。
    const okRecorder = createNdjsonRecorder(file);
    okRecorder.write({ at: 't', model: 'm' });
    await okRecorder.close();
    assert.equal(readFileSync(file, 'utf8').split('\n').filter(Boolean).length, 1);

    // S-08：把文件变只读，重新以追加模式打开会异步触发 stream 'error'——
    // 未挂监听时会以未捕获异常崩掉进程；修复后降级为停止记录。
    chmodSync(file, 0o444);
    const recorder = createNdjsonRecorder(file);
    await sleep(50); // 等 open 失败的 'error' 事件到达
    assert.doesNotThrow(() => recorder.write({ at: 't2', model: 'm2' }), '失败后 write 必须静默降级而不是抛错');
    await sleep(20);
    // close 对已失败的流必须显式拒绝原始错误（不吞错），而不是抛 ERR_STREAM_DESTROYED。
    await assert.rejects(() => recorder.close(), (err) => /EPERM|EACCES|EBUSY/.test(String(err?.code ?? err)));
  } finally {
    try { chmodSync(file, 0o666); } catch { /* 文件可能尚未创建 */ }
    rmSync(dir, { recursive: true, force: true });
  }
});

test('S-09：平台客户端中途断开，计量记录仍恰好落一条且带 error 码（经落盘验证）', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'meter-s09-'));
  const file = join(dir, 'meter.ndjson');
  const records = [];
  const recorder = createNdjsonRecorder(file);
  const upstream = http.createServer((req, res) => {
    req.resume(); // 必须先把请求流放行，否则流保持 paused、'end' 不触发
    req.on('end', () => {
      res.setHeader('content-type', 'application/json');
      res.write('{"partial":'); // 故意不 end：保持响应打开，等平台侧断开
    });
  });
  const upstreamPort = await listen(upstream);
  const server = createProxyServer({ upstreamOrigin: `http://127.0.0.1:${upstreamPort}`, onRecord: (r) => { records.push(r); recorder.write(r); } });
  const proxyPort = await listen(server);
  try {
    const controller = new AbortController();
    const response = await fetch(`http://127.0.0.1:${proxyPort}/api/anthropic/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'test/model-abort' }),
      signal: controller.signal,
    });
    await sleep(50); // 等上游写出首个响应块
    controller.abort(); // 平台中途断开
    assert.equal(await waitFor(() => records.length === 1), true, '平台断开后必须仍产生计量记录');
    await recorder.close(); // 刷盘后再读文件，断言确实落盘
    const lines = readFileSync(file, 'utf8').split('\n').filter(Boolean);
    assert.equal(lines.length, 1, `平台断开后每请求仍恰好一行计量记录，实际 ${lines.length} 行`);
    const record = JSON.parse(lines[0]);
    assert.equal(record.model, 'test/model-abort');
    assert.ok(record.error, `记录必须带 error 码，实际：${JSON.stringify(record)}`);
    assert.match(String(record.error), /^[A-Za-z0-9_]+$/, 'error 只能是错误码，不得携带底层错误消息文本');
    assert.equal(record.status, 200, '响应头已回给平台，状态应保留 200');
  } finally {
    await recorder.close().catch(() => {});
    await close(server);
    await close(upstream);
    rmSync(dir, { recursive: true, force: true });
  }
});

test('S-09：上游响应中途断开，计量行恰好一条、带 error 码且状态保留已收到的 200', async () => {
  const records = [];
  const upstream = http.createServer((req, res) => {
    req.resume(); // 必须先把请求流放行，否则流保持 paused、'end' 不触发
    req.on('end', () => {
      res.setHeader('content-type', 'application/json');
      res.write('{"partial":');
      setTimeout(() => { res.socket?.destroy(); res.destroy(); }, 20); // 上游中途断开
    });
  });
  const upstreamPort = await listen(upstream);
  const server = createProxyServer({ upstreamOrigin: `http://127.0.0.1:${upstreamPort}`, onRecord: (r) => records.push(r) });
  const proxyPort = await listen(server);
  try {
    try {
      const response = await fetch(`http://127.0.0.1:${proxyPort}/api/anthropic/v1/messages`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'test/model-upstream-drop' }),
      });
      await response.text(); // 上游断开后读取必然失败，具体异常类型不进断言
    } catch { /* 平台侧读取失败是本场景预期 */ }
    assert.equal(await waitFor(() => records.length === 1), true, '上游断开后必须恰好落一条计量记录');
    assert.equal(records.length, 1, '每请求恰好一行（不得因断开重复或丢失）');
    assert.ok(records[0].error, `记录必须带 error 码，实际：${JSON.stringify(records[0])}`);
    assert.match(String(records[0].error), /^[A-Za-z0-9_]+$/, 'error 只能是错误码');
    assert.equal(records[0].status, 200, '已收到上游响应头，状态应保留 200');
  } finally {
    await close(server);
    await close(upstream);
  }
});
