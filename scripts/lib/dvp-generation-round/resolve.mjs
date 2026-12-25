/** 项目登记、输入目录与生成件定位：只读文件系统，不写文件、不发请求。 */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { codedError } from '../dvp-learning-round/errors.mjs';

export function loadRegistry(registryPath) {
  if (!existsSync(registryPath)) throw codedError('REGISTRY_MISSING', registryPath);
  const raw = readFileSync(registryPath, 'utf8').replace(/^\uFEFF/, '');
  try {
    return JSON.parse(raw);
  } catch {
    throw codedError('REGISTRY_INVALID', 'JSON 解析失败');
  }
}

export function projectDirectoryOf(registryPath, dir) {
  return join(dirname(registryPath), dir);
}

function isRealFile(path) {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

function isPlainBaselineFileName(name) {
  return name !== '.' && name !== '..' && !name.includes('/') && !name.includes('\\');
}

/** 人工 DVP 只在评分侧使用；缺失或歧义返回原因码，由调用方在评分前裁决。 */
function locateBaselineXlsx(baselinePlanDir, baselineFile) {
  if (!existsSync(baselinePlanDir)) return { path: null, error: 'BASELINE_NOT_FOUND' };
  if (typeof baselineFile === 'string') {
    if (!isPlainBaselineFileName(baselineFile)) return { path: null, error: 'BASELINE_FILE_INVALID' };
    const specifiedPath = join(baselinePlanDir, baselineFile);
    if (!isRealFile(specifiedPath)) return { path: null, error: 'BASELINE_FILE_NOT_FOUND' };
    return { path: specifiedPath, error: null };
  }
  let names;
  try {
    names = readdirSync(baselinePlanDir)
      .filter((name) => /\.xlsx$/i.test(name) && !name.startsWith('~$'))
      .filter((name) => isRealFile(join(baselinePlanDir, name)));
  } catch {
    return { path: null, error: 'BASELINE_NOT_FOUND' };
  }
  if (names.length === 0) return { path: null, error: 'BASELINE_NOT_FOUND' };
  if (names.length > 1) return { path: null, error: 'BASELINE_AMBIGUOUS' };
  return { path: join(baselinePlanDir, names[0]), error: null };
}

/** 定位输入三目录、人工 DVP、生成件、对照 outDir、另存路径与摘要路径。 */
export function locateProjectFiles({ projectDir, shortName, roundId, baselineFile }) {
  const workspaceDir = join(projectDir, 'workspace');
  const protocolDir = join(workspaceDir, '1-Protocal');
  const alsDir = join(workspaceDir, '2-ALS');
  const crfDir = join(workspaceDir, '3-CRF');
  const baselineDir = join(projectDir, 'baseline');
  const baselinePlanDir = join(baselineDir, '4-Data Validation Plan');
  const { path: baselinePath, error: baselineError } = locateBaselineXlsx(baselinePlanDir, baselineFile);
  const generatedPath = join(workspaceDir, '4-DVP', `${shortName}_DVP_${roundId}_TemplateMatched.xlsx`);
  const compareOutDir = join(workspaceDir, '4-DVP', 'comparison', roundId);
  const deliverableDir = join(projectDir, 'comparison', roundId);
  const deliverableExcelPath = join(deliverableDir, `${shortName}_DVP_${roundId}_完整对照差异.xlsx`);
  return {
    projectDir,
    workspaceDir,
    protocolDir,
    alsDir,
    crfDir,
    baselineDir,
    baselinePath,
    baselineError,
    generatedPath,
    compareOutDir,
    deliverableDir,
    deliverableExcelPath,
    projectSummaryPath: join(compareOutDir, 'generation-round-summary.json'),
  };
}
