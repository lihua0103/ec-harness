/** 学习轮对照 manifest（edc-build-round-diff）读取与摘要：缺文件/畸形返回稳定错误码，不抛错。 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function isCount(value) {
  return Number.isSafeInteger(value) && value >= 0;
}

export function readDiffSummary({ outputDir, roundId }) {
  const path = join(outputDir, `round-${roundId}-diff.json`);
  if (!existsSync(path)) return { summary: null, error: 'DIFF_MANIFEST_MISSING' };
  let manifest;
  try {
    manifest = JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return { summary: null, error: 'DIFF_MANIFEST_INVALID' };
  }
  if (!isPlainObject(manifest)) return { summary: null, error: 'DIFF_MANIFEST_INVALID' };
  if (manifest.sections !== undefined && !isPlainObject(manifest.sections)) {
    return { summary: null, error: 'DIFF_MANIFEST_INVALID' };
  }
  if (manifest.differingTotal !== undefined && !isCount(manifest.differingTotal)) {
    return { summary: null, error: 'DIFF_MANIFEST_INVALID' };
  }
  if (manifest.pages !== undefined && !Array.isArray(manifest.pages)) {
    return { summary: null, error: 'DIFF_MANIFEST_INVALID' };
  }
  const hasSections = manifest.sections !== undefined;
  const hasDifferingTotal = manifest.differingTotal !== undefined;
  if (!hasSections && !hasDifferingTotal) return { summary: null, error: 'DIFF_MANIFEST_INVALID' };
  if (!hasDifferingTotal) {
    // PROD02：缺 differingTotal 仅当既有结构可证为空轮时放行，未知非空不推 0。
    const sectionsEmpty = Object.keys(manifest.sections).length === 0;
    const pagesEmpty = manifest.pages === undefined || manifest.pages.length === 0;
    if (!sectionsEmpty || !pagesEmpty) return { summary: null, error: 'DIFF_MANIFEST_INVALID' };
  }
  return {
    summary: {
      roundId: manifest.roundId ?? null,
      baseline: manifest.baseline ?? null,
      generated: manifest.generated ?? null,
      sections: hasSections ? manifest.sections : null,
      differingTotal: hasDifferingTotal ? manifest.differingTotal : null,
      attribution: manifest.attribution ?? null,
    },
    error: null,
  };
}
