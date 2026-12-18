/** 运维显式固定一个备份，不搜索目录、不把配置意向当作实际覆盖。 */
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { sha256, verifyBackup, type BackupVerification } from './backup.js';

export type RestoreState = 'UNKNOWN' | 'VERIFIED' | 'FAILED';
export interface StorageSnapshot {
  backupVerifiedAt?: string;
  backupCreatedAt?: string;
  backupManifestDigest?: string;
  backupStatus: 'UNKNOWN' | 'INVALID' | 'VERIFIED';
  restoreStatus: RestoreState;
  backupCoverage: {
    controlStore: boolean | null;
    sealedArtifacts: boolean | null;
    knowledgeStore: boolean | null;
    nativeSessionHomes: false;
  };
}

export function unknownStorage(status: 'UNKNOWN' | 'INVALID' = 'UNKNOWN'): StorageSnapshot {
  return {
    backupStatus: status, restoreStatus: 'UNKNOWN',
    backupCoverage: { controlStore: null, sealedArtifacts: null, knowledgeStore: null, nativeSessionHomes: false },
  };
}

export function verifiedCoverage(
  result: BackupVerification, digest: string, location: string, restoreStatus: RestoreState,
): StorageSnapshot {
  const m = result.manifest;
  if (!result.ok || result.problems.length || m.engine !== 'postgresql' || !m.pg?.database ||
      !/^[a-f0-9]{64}$/.test(digest) || !Number.isFinite(Date.parse(m.createdAt)) ||
      location.split('/').at(-1) !== encodeURIComponent(m.pg.database)) return unknownStorage('INVALID');
  return {
    backupStatus: 'VERIFIED', backupVerifiedAt: new Date().toISOString(),
    backupCreatedAt: m.createdAt, backupManifestDigest: digest, restoreStatus,
    backupCoverage: { controlStore: true, sealedArtifacts: !!m.artifacts, knowledgeStore: !!m.knowledge, nativeSessionHomes: false },
  };
}

/** 仅信任运维配置固定摘要的恢复演练回执。备份校验成功与恢复演练成功分开。 */
async function readDrill(env: NodeJS.ProcessEnv, digest: string): Promise<RestoreState> {
  if (!env.EC_CLINICAL_RESTORE_RECEIPT) return 'UNKNOWN';
  try {
    const data = await readFile(env.EC_CLINICAL_RESTORE_RECEIPT);
    if (sha256(data) !== env.EC_CLINICAL_RESTORE_RECEIPT_SHA256) return 'UNKNOWN';
    const receipt = JSON.parse(data.toString('utf8'));
    if (receipt.manifestDigest !== digest || receipt.kind !== 'guarded-restore/v1') return 'UNKNOWN';
    return receipt.ok === true ? 'VERIFIED' : receipt.ok === false ? 'FAILED' : 'UNKNOWN';
  } catch { return 'UNKNOWN'; }
}

export async function loadStorageSnapshot(location: string, env: NodeJS.ProcessEnv = process.env): Promise<StorageSnapshot> {
  const directory = env.EC_CLINICAL_BACKUP_DIR;
  const digest = env.EC_CLINICAL_BACKUP_SHA256;
  if (!directory || !digest) return unknownStorage();
  try {
    const current = async () => sha256(await readFile(join(directory, 'manifest.json')));
    if (await current() !== digest) return unknownStorage('INVALID');
    const result = await verifyBackup(directory);
    if (await current() !== digest) return unknownStorage('INVALID');
    return verifiedCoverage(result, digest, location, await readDrill(env, digest));
  } catch { return unknownStorage('INVALID'); }
}
