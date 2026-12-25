// 模型计量代理的转发层：收平台的请求 → 原样发上游 → 原样回平台，同时旁路计量。
// 请求体先收完再转发（本地代理，平台请求均为 JSON）；响应体逐块透传、不攒包（SSE 必须
// 流式到达平台），透传的同时旁路一份到计量缓冲（有上限，防大响应撑内存）。
import http from 'node:http';
import https from 'node:https';
import { createSseUsageCollector, extractJsonUsage, extractRequestModel, pickRequestId, buildMeterRecord } from './parser.mjs';

// RFC 9110 §7.6.1 逐跳头：转发时丢弃；host 由上游地址重写，其余头（含凭据头）原样透传。
const HOP_BY_HOP = ['connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'te', 'trailer', 'transfer-encoding', 'upgrade'];
const REQUEST_BODY_CAP = 2 * 1024 * 1024; // 计量旁路的上限：只影响 model 字段能否解析，不影响转发
const RESPONSE_BODY_CAP = 5 * 1024 * 1024; // 计量旁路的上限：超出就不再收集，用量解析会拿到残缺文本

// 契约：createProxyServer({ upstreamOrigin, onRecord }) 返回未 listen 的 http.Server。
// upstreamOrigin 形如 'https://open.bigmodel.cn'，只替换 scheme/host/port，路径与查询串
// 原样保留（平台请求 /api/anthropic/v1/messages → 上游同路径）。每个请求结束时恰好调用
// 一次 onRecord(record)，record 由 buildMeterRecord 组装；上游连不上也调用（status:null、
// error:错误码）。不监听任何地址——由调用方决定（本项目只允许 127.0.0.1）。
export function createProxyServer({ upstreamOrigin, onRecord }) {
  const upstream = new URL(upstreamOrigin);
  if (upstream.protocol !== 'http:' && upstream.protocol !== 'https:') {
    throw new Error(`--upstream 必须是 http(s) 地址，收到：${upstreamOrigin}`);
  }
  const send = upstream.protocol === 'https:' ? https.request : http.request;
  const stripHopByHop = (headers) => {
    const copy = { ...headers };
    for (const name of HOP_BY_HOP) delete copy[name];
    return copy;
  };
  const collectSseUsage = (text) => {
    const collector = createSseUsageCollector();
    collector.feed(text);
    return collector.result();
  };

  const server = http.createServer((req, res) => {
    const startedAt = Date.now();
    // 计量旁路：请求体（取 model）与响应体（取 usage）。只留白名单字段进 record。
    // S-01：转发与计量旁路分离——原始请求体逐 chunk 全量发给上游（content-length 保持
    // 与请求体一致），计量副本超过上限后只丢旁路的 chunk，截断只影响 model 能否解析。
    const requestChunks = [];
    let requestBytes = 0;
    let responseChunks = [];
    let upRes = null;
    const target = upstream.origin + (req.url ?? '/');
    const headers = stripHopByHop(req.headers);
    headers.host = upstream.host;
    let upstreamDead = false; // 上游已失效：请求体只留旁路副本，不再向其写入
    const upstreamReq = send(target, { method: req.method, headers }, (response) => {
      upRes = response;
      // 响应头原样回给平台（去逐跳头）；transfer-encoding 交给 Node 自动分块，字节内容不变。
      const responseHeaders = stripHopByHop(upRes.headers);
      delete responseHeaders['transfer-encoding'];
      res.writeHead(upRes.statusCode ?? 502, responseHeaders);
      let responseBytes = 0;
      upRes.on('data', (chunk) => {
        if (responseBytes + chunk.length <= RESPONSE_BODY_CAP) {
          responseChunks.push(chunk);
          responseBytes += chunk.length;
        }
        // 平台先断开就不必再写；res.write 对已销毁响应会抛错，必须先判。
        if (res.destroyed || res.writableEnded) return;
        if (res.write(chunk) === false) upRes.pause(); // 背压：平台消化不了就暂缓上游
      });
      res.on('drain', () => upRes.resume());
      upRes.on('end', () => {
        res.end();
        emitRecord();
      });
      upRes.on('error', (err) => {
        res.destroy();
        emitRecord({ error: err?.code ?? 'UPSTREAM_RESPONSE_ERROR' });
      });
    });
    upstreamReq.on('error', (err) => {
      upstreamDead = true;
      // 上游连不上：给平台一个不含凭据的 502，计量行照写（status:null）。
      const code = String(err?.code ?? 'UNKNOWN').replace(/[^A-Za-z0-9_]/g, '') || 'UNKNOWN';
      if (!res.destroyed && !res.writableEnded) {
        res.writeHead(502, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { type: 'upstream_connection_failed', code } }));
      }
      emitRecord({ error: code });
    });
    // 请求体方向的背压：上游消化不了就暂缓读平台，drain 后恢复。
    upstreamReq.on('drain', () => req.resume());
    // 平台中途断开：中止上游转发；计量行仍落（error=ECONNRESET），保证每请求一行。
    res.on('close', () => {
      if (!res.writableEnded && !upstreamReq.destroyed) upstreamReq.destroy();
    });

    let recorded = false;
    const emitRecord = ({ error = null } = {}) => {
      if (recorded) return;
      recorded = true;
      const requestText = Buffer.concat(requestChunks).toString('utf8');
      const responseText = Buffer.concat(responseChunks).toString('utf8');
      const contentType = upRes ? String(upRes.headers['content-type'] ?? '') : '';
      const stream = contentType.includes('text/event-stream');
      const usage = stream ? collectSseUsage(responseText) : extractJsonUsage(responseText);
      const ids = pickRequestId(upRes?.headers ?? {});
      onRecord(
        buildMeterRecord({
          at: new Date().toISOString(),
          method: req.method,
          path: req.url,
          model: extractRequestModel(requestText),
          status: upRes?.statusCode ?? null,
          durationMs: Date.now() - startedAt,
          requestId: ids.requestId,
          requestIdSource: ids.requestIdSource,
          inputTokens: usage.inputTokens,
          outputTokens: usage.outputTokens,
          stream,
          error,
          parseError: usage.parseError,
        }),
      );
    };

    req.on('data', (chunk) => {
      if (requestBytes + chunk.length <= REQUEST_BODY_CAP) {
        requestChunks.push(chunk);
        requestBytes += chunk.length;
      }
      if (upstreamDead || upstreamReq.destroyed) return;
      if (upstreamReq.write(chunk) === false) req.pause();
    });
    req.on('end', () => {
      if (!upstreamDead && !upstreamReq.destroyed) upstreamReq.end();
    });
    // 平台请求流异常（畸形请求等）：中止上游请求避免连接悬挂；计量行走上游错误分支。
    req.on('error', () => {
      if (!upstreamReq.destroyed) upstreamReq.destroy();
    });
    // res 的 error（如客户端异常断开时的 ERR_STREAM_DESTROYED）吞掉即可，不进计量行。
    res.on('error', () => {});
  });
  return server;
}
