/** 驱动脚本的错误码工具：错误对象带稳定 code，消息不拼接凭据与正文。 */

export function codedError(code, detail = '') {
  const error = new Error(detail ? `${code}: ${detail}` : code);
  error.code = code;
  return error;
}

/** 取错误码：优先 error.code，其次消息冒号前的稳定码，最后 UNKNOWN。 */
export function errorCodeOf(error) {
  const code = error && typeof error === 'object' ? error.code : undefined;
  if (typeof code === 'string' && code.trim()) return code.trim();
  const message = error instanceof Error ? error.message : String(error ?? '');
  const head = message.split(':')[0]?.trim();
  return head || 'UNKNOWN';
}
