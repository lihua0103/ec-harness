/** 工具入参解码：base64 字符集校验＋解码回读比对（Buffer.from 会静默忽略垃圾字符，
 *  回读不一致即拒）；空与非法分专用 code，超限才落到调用方指定的 TOO_LARGE code。 */
import { EdcBuildError } from './errors.js';

const BASE64_PATTERN = /^[A-Za-z0-9+/]+={0,2}$/;
/** 输入字节上限：16MB 原始内容。 */
const MAX_INPUT_BYTES = 16 * 1024 * 1024;

export function decodeInput(value: string, tooLargeCode: string): Buffer {
  const normalized = value.trim();
  if (!normalized) throw new EdcBuildError('INPUT_EMPTY', 'base64 输入为空');
  if (!BASE64_PATTERN.test(normalized)) throw new EdcBuildError('INPUT_BASE64_INVALID', '输入含非法 base64 字符');
  const buffer = Buffer.from(normalized, 'base64');
  if (buffer.toString('base64') !== normalized) throw new EdcBuildError('INPUT_BASE64_INVALID', 'base64 解码回读不一致（长度或填充非法）');
  if (buffer.length > MAX_INPUT_BYTES) throw new EdcBuildError(tooLargeCode, `输入解码后 ${buffer.length} 字节，超出 ${MAX_INPUT_BYTES}`);
  return buffer;
}
