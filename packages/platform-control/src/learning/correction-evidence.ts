/** 工件名称仅供本机控制面定位。投递只带内容摘要和版本化证据指纹，不传封存路径、文件名或备注。 */
import { createHash } from 'node:crypto';
import type { ClinicalCorrection } from '@ec-clinical/platform-knowledge/learning';
import { PlatformError } from '../registry.js';
import type { ArtifactRecord, RunRecord } from '../store.js';

type Evidence = { artifactDigest: string; artifactRef: string };
type Target = Pick<ArtifactRecord, 'name' | 'createdAt' | 'digest'> & { runId: string };

export function splitCorrection(raw: unknown) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || !('target' in raw)) return { annotation: raw };
  const { target, ...annotation } = raw;
  if (!target || typeof target !== 'object' || Array.isArray(target) ||
      Object.keys(target).length !== 4 ||
      !['runId', 'name', 'createdAt', 'digest'].every(key => {
        const value = (target as Record<string, unknown>)[key];
        return typeof value === 'string' && value.trim() && !value.includes('\0');
      })) throw new PlatformError('CORRECTION_ARTIFACT_INVALID');
  return { annotation, target: target as Target };
}

function fingerprint(run: RunRecord, file: ArtifactRecord, c: ClinicalCorrection): string {
  const { orgId, region, pluginId, projectId } = run.knowledge!;
  return createHash('sha256').update(JSON.stringify([
    'correction-artifact-v1', orgId, region, pluginId, projectId, run.runId, run.inputDigest,
    file.name, file.createdAt, file.sealedAt, file.digest, c.roleId, c.scenario, c.edc,
    c.baseline, c.visit, c.form, c.field, c.condition, c.before, c.after, c.reasonCode,
  ])).digest('hex');
}

/** 多份业务工件必须明示 Run、名称、登记版本及摘要。仅独立说明附件不构成可纠正的规则工件。
 * 入队、重试均在已授权事务中读取同一 Run。重试按已冻结的证据指纹定位，不按文件顺序重新挑选。 */
export function correctionEvidence(
  run: RunRecord, files: readonly ArtifactRecord[], clinical: ClinicalCorrection,
  selector?: Target | Evidence, verify?: (file: ArtifactRecord) => void,
): Evidence {
  const candidates = files.filter(file => {
    if (!/^[a-f0-9]{64}$/.test(file.digest) || /\.(?:md|txt|log|rst)$/i.test(file.name)) return false;
    if (process.env.NODE_ENV === 'production' &&
        (!file.name || !file.createdAt || !file.sealedAt || !file.sealedPath)) return false;
    if (!selector) return true;
    if ('artifactRef' in selector)
      return file.digest === selector.artifactDigest && fingerprint(run, file, clinical) === selector.artifactRef;
    return run.runId === selector.runId && file.name === selector.name &&
      file.createdAt === selector.createdAt && file.digest === selector.digest;
  });
  if (candidates.length !== 1) throw new PlatformError('CORRECTION_ARTIFACT_UNRESOLVED');
  const file = candidates[0]!;
  verify?.(file);
  return { artifactDigest: file.digest, artifactRef: fingerprint(run, file, clinical) };
}
