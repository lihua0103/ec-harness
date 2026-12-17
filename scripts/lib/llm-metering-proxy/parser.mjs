// 模型计量代理的解析纯函数：SSE 用量帧、非流式 JSON 用量、请求体 model、响应追踪 ID、
// 计量行组装。全部对缺字段宽容：取不到就给 null，只有真正的 JSON 语法错误才记 parseError。
// 这里不接触请求头（凭据在头里），计量行只含白名单字段。

// 契约：createSseUsageCollector() 返回 { feed(text), result() }。feed 可分多次喂入，允许
// SSE 帧跨块边界（按空行切帧，不完整的尾巴留到下次）；result() 返回
// { inputTokens, outputTokens, parseError }。只认 data: 行的 JSON：
// type=message_start 取 message.usage.input_tokens；type=message_delta 取
// usage.output_tokens（保留最后一个，协议里是累计值），usage.input_tokens 作为
// input_tokens 的回退（2026-12-13 实测 BigModel 的 message_start 把 input_tokens 报成 0，
// 真值只在 message_delta 里），0 和缺字段同样视为「未上报」；缺 usage 的帧静默跳过。
export function createSseUsageCollector() {
  let buffer = '';
  let inputTokens = null;
  let deltaInputTokens = null;
  let outputTokens = null;
  let parseError;
  const feed = (text) => {
    buffer = (buffer + String(text)).replace(/\r\n/g, '\n');
    let boundary;
    while ((boundary = buffer.indexOf('\n\n')) >= 0) {
      const frame = buffer.slice(0, boundary);
      buffer = buffer.slice(boundary + 2);
      handleFrame(frame);
    }
  };
  const handleFrame = (frame) => {
    const dataLines = frame
      .split('\n')
      .filter((line) => line.startsWith('data:'))
      .map((line) => line.slice(5).trim());
    // 只有 event:/注释（冒号开头）的帧不含用量，属正常，跳过。
    if (dataLines.length === 0) return;
    let parsed;
    try {
      parsed = JSON.parse(dataLines.join('\n'));
    } catch (err) {
      parseError = `SSE data 非 JSON：${err.message}`;
      return;
    }
    if (!parsed || typeof parsed !== 'object') {
      parseError = 'SSE data 不是 JSON 对象';
      return;
    }
    if (parsed.type === 'message_start') {
      const value = parsed.message?.usage?.input_tokens;
      if (typeof value === 'number' && Number.isFinite(value) && value > 0) inputTokens = value;
    } else if (parsed.type === 'message_delta') {
      const value = parsed.usage?.output_tokens;
      if (typeof value === 'number' && Number.isFinite(value)) outputTokens = value;
      const deltaInput = parsed.usage?.input_tokens;
      if (typeof deltaInput === 'number' && Number.isFinite(deltaInput) && deltaInput > 0) deltaInputTokens = deltaInput;
    }
  };
  const result = () => ({ inputTokens: inputTokens ?? deltaInputTokens, outputTokens, parseError });
  return { feed, result };
}

// 契约：extractRequestModel(bodyText) 解析请求体 JSON 顶层的 model 字段；任何解析失败（含
// 非 JSON、缺 model、空串）返回 null。
export function extractRequestModel(bodyText) {
  try {
    const parsed = JSON.parse(bodyText);
    return typeof parsed?.model === 'string' && parsed.model !== '' ? parsed.model : null;
  } catch {
    return null;
  }
}

// 契约：extractJsonUsage(bodyText) 从非流式响应 JSON 取 usage.input_tokens / usage.output_tokens；
// 返回 { inputTokens, outputTokens, parseError }。响应体不是 JSON 才记 parseError；
// 是 JSON 但缺 usage 字段不算错误，对应项为 null。
export function extractJsonUsage(bodyText) {
  let parsed;
  try {
    parsed = JSON.parse(bodyText);
  } catch (err) {
    return { inputTokens: null, outputTokens: null, parseError: `响应体非 JSON：${err.message}` };
  }
  const usage = parsed && typeof parsed === 'object' ? parsed.usage : undefined;
  const number = (value) => (typeof value === 'number' && Number.isFinite(value) ? value : null);
  return { inputTokens: number(usage?.input_tokens), outputTokens: number(usage?.output_tokens), parseError: undefined };
}

// 契约：pickRequestId(headers) 依次找 x-request-id、request-id、x-trace-id，取第一个非空值，
// 并报出用的是哪个（requestIdSource）；都没有则两者均为 null。headers 是响应头对象（小写键）。
export function pickRequestId(headers) {
  const asText = (value) => {
    if (typeof value === 'string' && value !== '') return value;
    if (Array.isArray(value)) return value.find((item) => typeof item === 'string' && item !== '') ?? null;
    return null;
  };
  for (const name of ['x-request-id', 'request-id', 'x-trace-id']) {
    const value = asText(headers[name]);
    if (value) return { requestId: value, requestIdSource: name };
  }
  return { requestId: null, requestIdSource: null };
}

// 契约：buildMeterRecord(字段) 组装一行计量记录，只含下面的白名单字段；请求头与请求体内容
// 一律不进入（凭据安全靠这条结构保证，不靠调用方自律）。error / parseError 只在有值时出现。
export function buildMeterRecord({
  at, method, path, model, status, durationMs, requestId, requestIdSource, inputTokens, outputTokens, stream, error, parseError,
}) {
  const record = { at, method, path, model, status, durationMs, requestId, requestIdSource, inputTokens, outputTokens, stream };
  if (error) record.error = error;
  if (parseError) record.parseError = parseError;
  return record;
}
