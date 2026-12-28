/** 不可逆文件引用（设计 4.5）：由文件指纹加盐后经带密钥的散列计算得到，不可逆推原件内容；
 *  同一原件在不同任务中的引用不同；密钥版本随引用记录；密钥不随知识库存储，由部署侧托管并轮换。 */
import { createHash, createHmac } from 'node:crypto';
import type { IrreversibleFileReference } from './types.js';
import { nonEmpty } from './types.js';

export interface IrreversibleReferenceInput {
  /** 原件字节或已计算的指纹（hex）；两者至少一个。 */
  bytes?: Buffer | Uint8Array | string;
  fingerprint?: string;
  /** 任务标识（盐的一部分）：同一原件在不同任务中的引用不同。 */
  taskId: string;
  /** 部署侧托管的密钥（不落知识库）。 */
  key: string | Buffer;
  keyVersion: string;
  fileType?: string;
  version?: string;
}

export function irreversibleFileReference(input: IrreversibleReferenceInput): IrreversibleFileReference {
  const { taskId, key, keyVersion } = input;
  if (!nonEmpty(taskId)) throw new Error('IRREVERSIBLE_REF_TASK_REQUIRED');
  if (!nonEmpty(keyVersion)) throw new Error('IRREVERSIBLE_REF_KEY_VERSION_REQUIRED');
  if ((typeof key === 'string' && key.length === 0) || (Buffer.isBuffer(key) && key.length === 0)) {
    throw new Error('IRREVERSIBLE_REF_KEY_REQUIRED');
  }
  let fingerprint = input.fingerprint;
  if (fingerprint === undefined) {
    if (input.bytes === undefined) throw new Error('IRREVERSIBLE_REF_INPUT_REQUIRED');
    const bytes = Buffer.isBuffer(input.bytes) ? input.bytes : typeof input.bytes === 'string' ? Buffer.from(input.bytes, 'utf8') : Buffer.from(input.bytes);
    fingerprint = createHash('sha256').update(bytes).digest('hex');
  }
  if (!/^[a-f0-9]{64}$/i.test(fingerprint)) throw new Error('IRREVERSIBLE_REF_FINGERPRINT_INVALID');
  const value = createHmac('sha256', key).update(`${fingerprint.toLowerCase()}\u0000${taskId}`).digest('hex');
  return {
    value,
    keyVersion,
    ...(input.fileType ? { fileType: input.fileType } : {}),
    ...(input.version ? { version: input.version } : {}),
  };
}
