/** 学习轮摘要落盘：单项目 <项目>/learning/<轮>/learning-round-summary.json，
 *  以及汇总目录 .runtime/train-20261218/SUMMARY/learning-round-<轮>-summary.json（按项目合并追加）。 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

function writeJson(path, value) {
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
}

export function writeProjectSummary({ outputDir, summary }) {
  const path = join(outputDir, 'learning-round-summary.json');
  writeJson(path, summary);
  return path;
}

export function summaryCollectionPath({ root, roundId }) {
  return join(root, '.runtime', 'train-20261218', 'SUMMARY', `learning-round-${roundId}-summary.json`);
}

/** 合并本轮各项目摘要到汇总文件：已有文件时按项目目录替换同项目条目、保留其他项目。 */
export function mergeRoundSummary({ root, roundId, summaries, now = new Date().toISOString() }) {
  const path = summaryCollectionPath({ root, roundId });
  let existing = [];
  if (existsSync(path)) {
    try {
      const parsed = JSON.parse(readFileSync(path, 'utf8'));
      if (Array.isArray(parsed?.projects)) existing = parsed.projects;
      else if (Array.isArray(parsed)) existing = parsed;
    } catch {
      existing = [];
    }
  }
  const byProject = new Map();
  for (const item of existing) {
    if (item && typeof item.project === 'string') byProject.set(item.project, item);
  }
  for (const summary of Array.isArray(summaries) ? summaries : []) {
    if (summary && typeof summary.project === 'string') byProject.set(summary.project, summary);
  }
  const payload = {
    roundId,
    updatedAt: now,
    projects: [...byProject.values()].sort((left, right) => String(left.project).localeCompare(String(right.project))),
  };
  writeJson(path, payload);
  return path;
}
