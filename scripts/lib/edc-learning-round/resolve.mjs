/** 学习轮项目登记、人工 ALS/草稿定位与输出目录准备：只读写本任务声明的路径。 */
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { codedError } from '../dvp-learning-round/errors.mjs';
import { locateRoundDraft } from '../edc-build-round/resolve.mjs';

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

/** 人工 ALS：workspace/2-ALS 下唯一工作簿；缺失/歧义返回原因码。 */
export function locateManualAls(alsDir) {
  if (!existsSync(alsDir)) return { path: null, errorCode: 'ALS_NOT_FOUND' };
  let names;
  try {
    names = readdirSync(alsDir)
      .filter((name) => /\.(xlsx|xls|xml)$/i.test(name) && !name.startsWith('~$'))
      .filter((name) => isRealFile(join(alsDir, name)));
  } catch {
    return { path: null, errorCode: 'ALS_NOT_FOUND' };
  }
  if (names.length === 0) return { path: null, errorCode: 'ALS_NOT_FOUND' };
  if (names.length > 1) return { path: null, errorCode: 'ALS_AMBIGUOUS' };
  return { path: join(alsDir, names[0]), errorCode: null };
}

/** 找本轮（buildRound）草稿：只认生成轮摘要记录或文件名/子目录带 buildRound 的草稿，不回退旧轮。 */
export function locateLearningDraft({ projectDir, buildRound }) {
  const found = locateRoundDraft({
    workspaceEdc: join(projectDir, 'workspace-edc'),
    roundId: buildRound,
  });
  return { ...found, exists: found.path !== null };
}

/** 在 DVP 工作区下建 learning/<round>/ 并把草稿 xml 复制进去。 */
export function prepareLearningOutput({ workspaceDir, roundId, draftPath }) {
  if (!existsSync(draftPath) || !isRealFile(draftPath)) {
    throw codedError('LEARNING_DRAFT_NOT_FOUND', draftPath);
  }
  const outputDir = join(workspaceDir, 'learning', roundId);
  mkdirSync(outputDir, { recursive: true });
  const copiedDraftPath = join(outputDir, basename(draftPath));
  if (resolve(copiedDraftPath) !== resolve(draftPath)) copyFileSync(draftPath, copiedDraftPath);
  return { outputDir, copiedDraftPath };
}
