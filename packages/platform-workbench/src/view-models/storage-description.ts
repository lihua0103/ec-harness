import type { StorageFacts } from '../api.js';

export function storageDescription(storage: StorageFacts): string {
  const verified = storage.backupStatus === 'VERIFIED' && !!storage.backupManifestDigest &&
    !!storage.backupCreatedAt && !!storage.backupVerifiedAt;
  const label = (value: boolean | null) => !verified || typeof value !== 'boolean'
    ? '未知' : value ? '已覆盖' : '未覆盖';
  const coverage = storage.backupCoverage;
  const restore = verified && storage.restoreStatus === 'VERIFIED' ? '通过'
    : verified && storage.restoreStatus === 'FAILED' ? '失败' : '未知';
  return [
    verified ? `备份 ${storage.backupCreatedAt}，核验 ${storage.backupVerifiedAt}`
      : storage.backupStatus === 'INVALID' ? '清单核验失败' : '无已核验清单',
    `控制库 ${label(coverage.controlStore)}`, `已封存成果 ${label(coverage.sealedArtifacts)}`,
    `知识库 ${label(coverage.knowledgeStore)}`, '原生会话目录 未覆盖', `恢复演练 ${restore}`,
  ].join(' · ');
}
