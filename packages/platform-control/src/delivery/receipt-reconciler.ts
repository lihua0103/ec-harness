/** 写后崩溃对账（EL-03）：仅在可信预存摘要与目标磁盘摘要一致时补记「写账事实」，
 *  绝不补签回执（不自动补 QC 判定或签名）；摘要不明或不一致时标 WRITE_RECONCILE_UNCERTAIN
 *  隔离，且不覆盖、不触碰目标文件。
 *
 *  fs 读摘要函数可注入以便测试；写账事实与隔离记录在内存中留存（PG 对应 delivery_outbox /
 *  delivery_write_facts，见 pg/migrations/el-03-final-receipt.sql），本模块不接生产存储。
 */
import { createHash } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import { isAbsolute, relative, resolve } from 'node:path';
import { PlatformError } from '../registry.js';
import { assertWorkspaceRelativePath } from './final-receipt.js';

/** 目标磁盘摘要读取结果：文件不存在返回 null。 */
export interface DiskDigest {
  sha256: string;
  sizeBytes: number;
}

/** 可注入的磁盘摘要读取函数（入参为已校验的工作区相对路径）。 */
export type DiskDigestReader = (relativePath: string) => DiskDigest | null;

/** 可信预存摘要：崩溃前已写入控制面/预存记录的摘要，是补记写账事实的唯一依据。 */
export interface TrustedPrewrittenDigest {
  sha256: string;
  sizeBytes: number;
}

export interface ReconcileIdentity {
  tenantId: string;
  projectId: string;
  artifactId: string;
  revision: number;
}

export interface ReconcileRequest {
  identity: ReconcileIdentity;
  /** 工作区相对路径（拒绝绝对路径与 .. 越界）。 */
  artifactPath: string;
  /** 可信预存摘要；缺失、非法或不明一律进入不确定隔离。 */
  trustedDigest: TrustedPrewrittenDigest | null | undefined;
  /** 崩溃前预留的写入围栏/尝试号（仅留痕，不用于补签）。 */
  fenceToken?: string | null;
}

/** 补记的写账事实：只证明“同一写事实已落盘”，不含任何回执/签发内容。 */
export interface WriteFact {
  kind: 'WRITE_FACT';
  identity: ReconcileIdentity;
  artifactPath: string;
  sha256: string;
  sizeBytes: number;
  status: 'RECONCILED_AFTER_CRASH';
  receiptIssued: false;
  recordedAt: string;
  fenceToken: string | null;
}

/** 不确定隔离记录：摘要不明/不一致/目标缺失，禁止覆盖目标与补签。 */
export interface UncertainIsolation {
  status: 'WRITE_RECONCILE_UNCERTAIN';
  identity: ReconcileIdentity;
  artifactPath: string;
  reasonCode: 'TRUSTED_DIGEST_MISSING' | 'DISK_TARGET_MISSING' | 'DIGEST_MISMATCH';
  trustedDigest: TrustedPrewrittenDigest | null;
  diskDigest: DiskDigest | null;
  recordedAt: string;
  targetOverwritten: false;
}

export interface ReconcileOutcome {
  status: 'WRITE_FACT_RECORDED' | 'WRITE_RECONCILE_UNCERTAIN' | 'ALREADY_RECORDED';
  fact: WriteFact | null;
  uncertain: UncertainIsolation | null;
  /** 恒为 false：对账绝不补签回执。 */
  receiptIssued: false;
  /** 恒为 false：对账不覆盖目标文件。 */
  targetOverwritten: false;
}

export interface ReceiptReconcilerOptions {
  readDiskDigest: DiskDigestReader;
  now?: () => string;
}

/** 基于文件系统的默认摘要读取器：路径必须落在 rootDir 内，越界视为不存在（不读）。 */
export function createFsDiskDigestReader(rootDir: string): DiskDigestReader {
  const root = resolve(rootDir);
  return (relativePath: string): DiskDigest | null => {
    const target = resolve(root, relativePath);
    const rel = relative(root, target);
    if (rel === '' || rel.startsWith('..') || isAbsolute(rel)) return null;
    try {
      const stat = statSync(target);
      if (!stat.isFile()) return null;
      const bytes = readFileSync(target);
      return { sha256: createHash('sha256').update(bytes).digest('hex'), sizeBytes: bytes.length };
    } catch {
      return null;
    }
  };
}

const validDigest = (value: unknown): value is TrustedPrewrittenDigest =>
  typeof value === 'object'
  && value !== null
  && typeof (value as TrustedPrewrittenDigest).sha256 === 'string'
  && /^[a-f0-9]{64}$/.test((value as TrustedPrewrittenDigest).sha256)
  && typeof (value as TrustedPrewrittenDigest).sizeBytes === 'number'
  && Number.isSafeInteger((value as TrustedPrewrittenDigest).sizeBytes)
  && (value as TrustedPrewrittenDigest).sizeBytes >= 0;

const identityKey = (identity: ReconcileIdentity): string =>
  `${identity.tenantId}\u0000${identity.projectId}\u0000${identity.artifactId}\u0000${identity.revision}`;

/** 写后崩溃对账器：内存留存写账事实与不确定隔离记录。 */
export class ReceiptReconciler {
  private readonly readDiskDigest: DiskDigestReader;
  private readonly now: () => string;
  private readonly factsByIdentity = new Map<string, WriteFact>();
  private readonly uncertainRecords: UncertainIsolation[] = [];

  constructor(options: ReceiptReconcilerOptions) {
    if (typeof options?.readDiskDigest !== 'function') {
      throw new PlatformError('WRITE_RECONCILE_UNCERTAIN', 'readDiskDigest required');
    }
    this.readDiskDigest = options.readDiskDigest;
    this.now = options.now ?? (() => new Date().toISOString());
  }

  /** 对账：只有可信预存摘要合法且与磁盘摘要逐项一致时补记写账事实；
   *  任何不确定都隔离并返回 WRITE_RECONCILE_UNCERTAIN，不覆盖目标、不补签回执。 */
  reconcile(request: ReconcileRequest): ReconcileOutcome {
    if (!request || typeof request !== 'object') {
      throw new PlatformError('WRITE_RECONCILE_UNCERTAIN', 'request required');
    }
    const path = assertWorkspaceRelativePath(request.artifactPath);
    const key = identityKey(request.identity);
    const recorded = this.factsByIdentity.get(key);
    if (recorded !== undefined) {
      return { status: 'ALREADY_RECORDED', fact: recorded, uncertain: null, receiptIssued: false, targetOverwritten: false };
    }
    const trusted = request.trustedDigest;
    if (!validDigest(trusted)) {
      return this.uncertain(request, path, 'TRUSTED_DIGEST_MISSING', null, null);
    }
    const diskDigest = this.readDiskDigest(path);
    if (diskDigest === null) {
      return this.uncertain(request, path, 'DISK_TARGET_MISSING', trusted, null);
    }
    if (
      typeof diskDigest.sha256 !== 'string'
      || !/^[a-f0-9]{64}$/.test(diskDigest.sha256)
      || diskDigest.sha256 !== trusted.sha256
      || diskDigest.sizeBytes !== trusted.sizeBytes
    ) {
      return this.uncertain(request, path, 'DIGEST_MISMATCH', trusted, diskDigest);
    }
    const fact: WriteFact = {
      kind: 'WRITE_FACT',
      identity: { ...request.identity },
      artifactPath: path,
      sha256: trusted.sha256,
      sizeBytes: trusted.sizeBytes,
      status: 'RECONCILED_AFTER_CRASH',
      receiptIssued: false,
      recordedAt: this.now(),
      fenceToken: request.fenceToken ?? null,
    };
    this.factsByIdentity.set(key, fact);
    return { status: 'WRITE_FACT_RECORDED', fact, uncertain: null, receiptIssued: false, targetOverwritten: false };
  }

  private uncertain(
    request: ReconcileRequest,
    path: string,
    reasonCode: UncertainIsolation['reasonCode'],
    trusted: TrustedPrewrittenDigest | null,
    diskDigest: DiskDigest | null,
  ): ReconcileOutcome {
    const record: UncertainIsolation = {
      status: 'WRITE_RECONCILE_UNCERTAIN',
      identity: { ...request.identity },
      artifactPath: path,
      reasonCode,
      trustedDigest: trusted,
      diskDigest,
      recordedAt: this.now(),
      targetOverwritten: false,
    };
    this.uncertainRecords.push(record);
    return { status: 'WRITE_RECONCILE_UNCERTAIN', fact: null, uncertain: record, receiptIssued: false, targetOverwritten: false };
  }

  /** 已补记的写账事实（按身份升序）。 */
  facts(): WriteFact[] {
    return [...this.factsByIdentity.values()];
  }

  /** 不确定隔离记录。 */
  uncertainties(): UncertainIsolation[] {
    return [...this.uncertainRecords];
  }
}
