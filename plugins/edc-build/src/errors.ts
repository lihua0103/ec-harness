/** 结构化业务错误：所有可预期失败都带稳定 code，工具层转 {ok:false,code,detail} 信封。 */
export class EdcBuildError extends Error {
  constructor(readonly code: string, message?: string) {
    // 消息携带 code 前缀：assert.throws(/CODE/) 与日志诊断都按字面匹配。
    super(message ? `${code}: ${message}` : code);
    this.name = 'EdcBuildError';
  }
}
/** 判定一个未知抛出是否带 code 的业务错误（含平台/依赖层抛出的 coded error）。 */
export function errorCodeOf(error: unknown): string | null {
  if (error instanceof EdcBuildError) return error.code;
  if (error instanceof Error && 'code' in error && typeof (error as { code?: unknown }).code === 'string') {
    return /^EDC_[A-Z_]+$/.test((error as { code: string }).code) ? (error as { code: string }).code : null;
  }
  return null;
}
