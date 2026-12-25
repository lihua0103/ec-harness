#!/usr/bin/env node
// 本地模型计量代理入口：坐在平台与真实模型供应商之间，原样转发 Anthropic Messages 格式的
// 请求，把每个响应里供应商报告的用量（输入/输出 token）、追踪 ID、模型名、耗时、状态码
// 逐条落成 NDJSON。凭据在请求头里由这里原样转发，日志（NDJSON）只含白名单字段，
// 不含任何请求头的值或请求体内容。只监听 127.0.0.1。
// 转发见 lib/llm-metering-proxy/forwarder.mjs，解析见 parser.mjs，落盘见 recorder.mjs。
// 用法：node scripts/llm-metering-proxy.mjs --listen 127.0.0.1:8787 --upstream https://open.bigmodel.cn --out <ndjson路径>
import { createProxyServer } from './lib/llm-metering-proxy/forwarder.mjs';
import { createNdjsonRecorder } from './lib/llm-metering-proxy/recorder.mjs';

const args = process.argv.slice(2);
// 契约：readOption('--name', fallback) 取紧随其后的参数值，没有就回退默认值（同 workbench-deployment 的 option）。
const readOption = (name, fallback) => {
  const index = args.indexOf(name);
  return index >= 0 && args[index + 1] ? args[index + 1] : fallback;
};

const listen = readOption('--listen', '127.0.0.1:8787');
const upstreamOrigin = readOption('--upstream', 'https://open.bigmodel.cn');
const out = readOption('--out', '');
if (!out) {
  console.error('用法：node scripts/llm-metering-proxy.mjs --listen 127.0.0.1:8787 --upstream https://open.bigmodel.cn --out <ndjson路径>');
  process.exit(1);
}
// 监听地址只允许本机回环：代理原样转发带凭据的请求，不能暴露到局域网。
const separator = listen.lastIndexOf(':');
const listenHost = separator > 0 ? listen.slice(0, separator) : '127.0.0.1';
const listenPort = Number(listen.slice(separator + 1));
if (listenHost !== '127.0.0.1' && listenHost !== 'localhost' && listenHost !== '::1') {
  console.error(`只允许监听本机回环地址（127.0.0.1 / localhost / ::1），收到：${listenHost}`);
  process.exit(1);
}
if (!Number.isInteger(listenPort) || listenPort < 0 || listenPort > 65535) {
  console.error(`--listen 端口不合法：${listen}`);
  process.exit(1);
}

const recorder = createNdjsonRecorder(out);
const server = createProxyServer({ upstreamOrigin, onRecord: (record) => recorder.write(record) });
server.listen(listenPort, listenHost, () => {
  console.log(`listening ${listenHost}:${listenPort} out=${out}`);
});

// 收到 SIGINT/SIGTERM：停止收新请求，等在途请求结束（server.close 的语义）再关落盘流，
// 保证 out 文件完整后才退出。closeIdleConnections 提前清掉空闲 keep-alive 连接。
let closing = false;
const shutdown = () => {
  if (closing) return;
  closing = true;
  const finish = () =>
    recorder.close()
      .then(() => process.exit(0))
      // S-08：落盘已失败时 close 以原始错误拒绝——显式告警并以非零码退出，不静默。
      .catch((err) => {
        console.error(`[llm-metering-proxy] 落盘收尾失败：${err?.code ?? ''} ${err?.message ?? err}`);
        process.exit(1);
      });
  server.close(() => finish());
  server.closeIdleConnections?.();
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
