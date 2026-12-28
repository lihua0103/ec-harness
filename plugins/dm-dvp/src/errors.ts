/** dm-dvp 稳定错误码错误类型。 */
export class DvpError extends Error {
  constructor(readonly code: string, message?: string) { super(message ?? code); }
}
