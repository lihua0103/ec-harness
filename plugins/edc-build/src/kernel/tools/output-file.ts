/** 草稿产物落盘：outDir 给定时写入 outDir/edc-build/<draftName>.xml；输出目录限在工作区内。 */
import { mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import { basename, isAbsolute, join, relative, resolve as resolvePath, sep } from 'node:path';
import { EdcBuildError } from '../../errors.js';

function isWithin(parent: string, child: string): boolean {
  const rel = relative(parent, child);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

function realpathNearestExisting(path: string): string {
  let ancestor = path;
  const tail: string[] = [];
  for (;;) {
    try {
      const realAncestor = realpathSync(ancestor);
      return tail.length === 0 ? realAncestor : join(realAncestor, ...tail);
    } catch {
      const parent = resolvePath(ancestor, '..');
      if (parent === ancestor) return path;
      tail.unshift(basename(ancestor));
      ancestor = parent;
    }
  }
}

/** 解析输出目录并校验落在进程工作目录内：已存在路径（含最近存在祖先）按真实路径校验防符号链接逃逸。 */
export function resolveWorkspaceOutputDir(rawPath: string): string {
  const cwd = resolvePath(process.cwd());
  const resolved = resolvePath(cwd, rawPath);
  if (!isWithin(cwd, resolved)) {
    throw new EdcBuildError('OUTPUT_OUTSIDE_WORKSPACE', `outDir 必须位于工作目录或其子目录内：${rawPath}`);
  }
  let realCwd = cwd;
  try {
    realCwd = realpathSync(cwd);
  } catch {
    // 工作目录不可 realpath 时退回词法路径。
  }
  if (!isWithin(realCwd, realpathNearestExisting(resolved))) {
    throw new EdcBuildError('OUTPUT_OUTSIDE_WORKSPACE', `outDir 必须位于工作目录或其子目录内：${rawPath}`);
  }
  return resolved;
}

export function writeDraftXml(outDir: unknown, draftName: string, bytes: Buffer): string | undefined {
  if (outDir === undefined) return undefined;
  if (typeof outDir !== 'string' || !outDir.trim()) {
    throw new EdcBuildError('OUTPUT_DIR_INVALID', 'outDir 必须是非空字符串路径');
  }
  if (!draftName || /[\\/]/.test(draftName) || draftName.includes('..') || draftName.includes('\u0000')) {
    throw new EdcBuildError('OUTPUT_DIR_INVALID', `草稿名不能作为文件名：${draftName}`);
  }
  const directory = join(resolveWorkspaceOutputDir(outDir.trim()), 'edc-build');
  const filePath = join(directory, `${draftName}.xml`);
  try {
    mkdirSync(directory, { recursive: true });
    writeFileSync(filePath, bytes);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new EdcBuildError('OUTPUT_WRITE_FAILED', `草稿写入失败：${reason}`);
  }
  return filePath;
}
