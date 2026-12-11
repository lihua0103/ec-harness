// assets.mjs —— 评阅侧资产的识别规则：路径段 blind（盲测目录），
// 或文件名含规则清单 / 评分模板 / 已填评分 / 盲测答案 / 抽样计划。
// 识别规则只有这一份，scan.mjs 与 manifest 检查都从这里取，保证口径一致。
import { existsSync, readdirSync } from 'node:fs';
import { join, relative, sep } from 'node:path';

/** 评阅侧资产的文件名特征（文件名含其一即认定；扫描匹配与资产列举共用同一份）。 */
export const REVIEWER_ASSET_NAME_PATTERNS = [
  'rule-expectations',
  'scoring-template',
  'scoring-filled',
  'blind-answers',
  'sampling-plan',
];

const SKIP_DIR_NAMES = new Set(['node_modules']);

function toPosixPath(value) {
  return value.split(sep).join('/');
}

function isReviewerAssetPath(relativePath) {
  const segments = relativePath.split('/');
  if (segments.includes('blind')) return true;
  const baseName = segments[segments.length - 1];
  return REVIEWER_ASSET_NAME_PATTERNS.some((pattern) => baseName.includes(pattern));
}

/** 契约：列出 fixturesRoot 下全部评阅侧资产（相对 fixturesRoot 的 posix 路径，升序）；目录缺失返回空数组。 */
export function listReviewerAssets(fixturesRoot) {
  if (!existsSync(fixturesRoot)) return [];
  const found = [];
  const visit = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        if (SKIP_DIR_NAMES.has(entry.name)) continue;
        visit(join(dir, entry.name));
      } else if (entry.isFile()) {
        const relativePath = toPosixPath(relative(fixturesRoot, join(dir, entry.name)));
        if (isReviewerAssetPath(relativePath)) found.push(relativePath);
      }
    }
  };
  visit(fixturesRoot);
  return found.sort();
}
