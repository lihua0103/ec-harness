/** 动态加载 plugins/edc-build/lib 的已构建对照引擎：lib 或导出缺失时给稳定错误码与清晰路径。 */
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { codedError } from '../dvp-learning-round/errors.mjs';

export function edcBuildLibPath(root) {
  return join(root, 'plugins', 'edc-build', 'lib', 'index.js');
}

/** 加载已构建产物；要求导出 alsDiffRound 与 benchmarkWorkbooks（评分侧必需），normalizeAlsWorkbook 可选记录。 */
export async function loadEdcBuildEngine({ root, importer = null } = {}) {
  const libPath = edcBuildLibPath(root);
  if (!existsSync(libPath)) {
    throw codedError('EDC_BUILD_LIB_MISSING', `未找到 ${libPath}；请先构建 plugins/edc-build 的 lib 产物`);
  }
  const load = typeof importer === 'function' ? importer : (url) => import(url);
  let module;
  try {
    module = await load(pathToFileURL(libPath).href);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw codedError('EDC_BUILD_LIB_LOAD_FAILED', `${libPath}: ${message}`);
  }
  if (typeof module?.alsDiffRound !== 'function') {
    throw codedError('EDC_BUILD_LIB_EXPORT_MISSING', `${libPath} 未导出 alsDiffRound`);
  }
  if (typeof module?.benchmarkWorkbooks !== 'function') {
    throw codedError('EDC_BUILD_LIB_EXPORT_MISSING', `${libPath} 未导出 benchmarkWorkbooks`);
  }
  return {
    libPath,
    alsDiffRound: module.alsDiffRound,
    benchmarkWorkbooks: module.benchmarkWorkbooks,
    normalizeAlsWorkbook: typeof module.normalizeAlsWorkbook === 'function' ? module.normalizeAlsWorkbook : null,
  };
}
