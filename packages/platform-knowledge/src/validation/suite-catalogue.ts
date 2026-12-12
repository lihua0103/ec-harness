/** KNW-08 的批准目录写入口：把「起草 → 具名独立批准 → 入批准目录」的纯函数结论落成
 *  注册侧可核对的目录条目，并给 registerValidator 提供失败关闭的准入校验。
 *
 *  目录条目绑定「登记口径」的验证器摘要（validation-protocol 的 validatorDigest 同公式），
 *  因为 registerValidator 收到的是安装套件本体；起草口径的套件摘要另由 suite-drafting 校验。
 *  未经批准签版本的套件在 requireApprovedValidators 开启时不进注册表，也不参与验证。 */
import { digest, type ValidationSuite } from '../schema.js';
import { validatorDigest } from '../validation-protocol.js';

/** 一条批准目录条目：哪个插件、哪个套件版本、哪个登记摘要、由谁在何时批准。 */
export interface ApprovedSuiteRecord {
  pluginId: string;
  suiteId: string;
  version: string;
  /** 登记口径的验证器摘要（validatorDigest 同公式），注册时逐字比对。 */
  validatorDigest: string;
  approverId: string;
  approvedAt: string;
  /** 版本签名：对上述字段取摘要，篡改任一字段即失配。 */
  signature: string;
}

/** 套件拒绝码：未入批准目录 / 摘要失配 / 签名失配 / 批准人非独立 / 形状非法。 */
export const SUITE_NOT_APPROVED = 'KNOWLEDGE_SUITE_NOT_APPROVED';
export const SUITE_DIGEST_MISMATCH = 'KNOWLEDGE_SUITE_DIGEST_MISMATCH';
export const SUITE_SIGNATURE_INVALID = 'KNOWLEDGE_SUITE_SIGNATURE_INVALID';
export const SUITE_APPROVAL_NOT_INDEPENDENT = 'KNOWLEDGE_SUITE_APPROVAL_NOT_INDEPENDENT';
export const SUITE_APPROVAL_INVALID = 'KNOWLEDGE_SUITE_APPROVAL_INVALID';

const HEX64 = /^[a-f0-9]{64}$/;

/** 版本签名：对条目除 signature 外的字段取规范摘要。 */
export function suiteAdmissionSignatureOf(record: Omit<ApprovedSuiteRecord, 'signature'>): string {
  return digest({
    pluginId: record.pluginId,
    suiteId: record.suiteId,
    version: record.version,
    validatorDigest: record.validatorDigest,
    approverId: record.approverId,
    approvedAt: record.approvedAt,
  });
}

/** 具名独立批准：批准人必须与作者不同，验证器摘要必须是 64 位十六进制；返回带签名的条目。
 *  approvedAt 由调用方给，本函数不读时钟。 */
export function approveSuiteVersion(input: {
  pluginId: string;
  suiteId: string;
  version: string;
  validatorDigest: string;
  authorId: string;
  approverId: string;
  approvedAt: string;
}): ApprovedSuiteRecord {
  for (const key of ['pluginId', 'suiteId', 'version', 'authorId', 'approverId'] as const) {
    const value = input[key];
    if (typeof value !== 'string' || !value.trim()) throw new Error(`${SUITE_APPROVAL_INVALID}:${key}`);
  }
  if (!HEX64.test(input.validatorDigest)) throw new Error(`${SUITE_APPROVAL_INVALID}:validatorDigest`);
  if (input.approverId === input.authorId) throw new Error(SUITE_APPROVAL_NOT_INDEPENDENT);
  const base = {
    pluginId: input.pluginId,
    suiteId: input.suiteId,
    version: input.version,
    validatorDigest: input.validatorDigest,
    approverId: input.approverId,
    approvedAt: input.approvedAt,
  };
  return { ...base, signature: suiteAdmissionSignatureOf(base) };
}

/** 批准目录（进程内）：按 pluginId:suiteId@version 存条目；重复登记同版本以主键语义拒绝。 */
export class SuiteCatalogue {
  private readonly entries = new Map<string, ApprovedSuiteRecord>();

  private static keyOf(pluginId: string, suiteId: string, version: string): string {
    return `${pluginId}:${suiteId}@${version}`;
  }

  /** 入目录：签名必须自洽；同键重复登记拒绝（换版走新 version）。 */
  admit(record: ApprovedSuiteRecord): void {
    const expected = suiteAdmissionSignatureOf(record);
    if (record.signature !== expected) throw new Error(SUITE_SIGNATURE_INVALID);
    const key = SuiteCatalogue.keyOf(record.pluginId, record.suiteId, record.version);
    if (this.entries.has(key)) throw new Error(`${SUITE_APPROVAL_INVALID}:duplicate`);
    this.entries.set(key, record);
  }

  get(pluginId: string, suiteId: string, version: string): ApprovedSuiteRecord | undefined {
    return this.entries.get(SuiteCatalogue.keyOf(pluginId, suiteId, version));
  }

  list(): ApprovedSuiteRecord[] {
    return [...this.entries.values()].sort((left, right) =>
      `${left.pluginId}:${left.suiteId}@${left.version}`.localeCompare(`${right.pluginId}:${right.suiteId}@${right.version}`));
  }

  /** 注册准入：未入目录即拒；已入目录但登记摘要不符（换用例/换目标）同样拒。 */
  assertRegistered(pluginId: string, suite: ValidationSuite): void {
    const entry = this.get(pluginId, suite.id, suite.version);
    if (entry === undefined) throw new Error(`${SUITE_NOT_APPROVED}:${pluginId}:${suite.id}@${suite.version}`);
    if (entry.validatorDigest !== validatorDigest(suite)) throw new Error(SUITE_DIGEST_MISMATCH);
  }

  /** 只读判定（工厂产出的套件用）：返回是否已按当前摘要入目录，不抛错。 */
  isRegistered(pluginId: string, suite: ValidationSuite): boolean {
    const entry = this.get(pluginId, suite.id, suite.version);
    return entry !== undefined && entry.validatorDigest === validatorDigest(suite);
  }
}
