/** 凭据读取：只从指定环境变量取 operator token；任何错误消息都不回显 token 值。 */
import { codedError } from './errors.mjs';

export function readOperatorToken(envName, env = process.env) {
  const raw = env && typeof env === 'object' ? env[envName] : undefined;
  if (typeof raw !== 'string' || !raw.trim()) throw codedError('OPERATOR_TOKEN_MISSING', envName);
  return raw.trim();
}
