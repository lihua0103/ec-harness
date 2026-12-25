/** 工具输入两种给法（base64 或工作目录内真实文件）与路径边界校验；工作目录约束防越界读取。 */
import { readFileSync, realpathSync, statSync } from 'node:fs';
import { basename, isAbsolute, relative, resolve as resolvePath, sep } from 'node:path';
import { EdcBuildError } from '../../errors.js';
import { decodeInput } from '../../input.js';

const MAX_INPUT_BYTES = 16 * 1024 * 1024;

export interface ResolvedInput {
  bytes: Buffer;
  fileName?: string;
}

function workspaceRoot(): { cwd: string; realCwd: string } {
  const cwd = resolvePath(process.cwd());
  let realCwd = cwd;
  try {
    realCwd = realpathSync(cwd);
  } catch {
    // 工作目录不可 realpath 时退回词法路径。
  }
  return { cwd, realCwd };
}

function isWithin(parent: string, child: string): boolean {
  const rel = relative(parent, child);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

/** 解析工作目录内真实文件路径；越界 / 不存在 / 非文件分别带稳定 code。 */
export function resolveWorkspaceFile(rawPath: string): { absolutePath: string; fileName: string } {
  const { cwd, realCwd } = workspaceRoot();
  const lexical = resolvePath(cwd, rawPath);
  if (!isWithin(cwd, lexical)) {
    throw new EdcBuildError('INPUT_PATH_OUTSIDE_WORKSPACE', `路径必须位于工作目录或其子目录内：${rawPath}`);
  }
  let realPath: string;
  try {
    realPath = realpathSync(lexical);
  } catch {
    throw new EdcBuildError('INPUT_FILE_NOT_FOUND', `输入文件不存在：${rawPath}`);
  }
  if (!isWithin(realCwd, realPath)) {
    throw new EdcBuildError('INPUT_PATH_OUTSIDE_WORKSPACE', `路径必须位于工作目录或其子目录内：${rawPath}`);
  }
  let isFile = false;
  try {
    isFile = statSync(realPath).isFile();
  } catch {
    isFile = false;
  }
  if (!isFile) throw new EdcBuildError('INPUT_NOT_A_FILE', `输入路径不是真实文件：${rawPath}`);
  return { absolutePath: realPath, fileName: basename(lexical) };
}

/** 解析工作目录内的基准目录（必须已存在）：词法与真实路径都必须落在进程工作目录内，防绝对路径越界读写。 */
export function resolveWorkspaceDirectory(rawPath: string, missingCode: string, outsideCode: string): string {
  const { cwd, realCwd } = workspaceRoot();
  const lexical = resolvePath(cwd, rawPath);
  if (!isWithin(cwd, lexical)) {
    throw new EdcBuildError(outsideCode, `目录必须位于工作目录或其子目录内：${rawPath}`);
  }
  let realPath: string;
  try {
    realPath = realpathSync(lexical);
  } catch {
    throw new EdcBuildError(missingCode, `工作目录不存在：${rawPath}`);
  }
  if (!isWithin(realCwd, realPath)) {
    throw new EdcBuildError(outsideCode, `目录必须位于工作目录或其子目录内：${rawPath}`);
  }
  return realPath;
}

function looksLikeBase64(text: string): boolean {
  return text.length > 0 && text.length % 4 === 0 && /^[A-Za-z0-9+/]+={0,2}$/.test(text);
}

function existingWorkspacePath(rawPath: string): boolean {
  const { cwd, realCwd } = workspaceRoot();
  const lexical = resolvePath(cwd, rawPath);
  try {
    return isWithin(cwd, lexical) && isWithin(realCwd, realpathSync(lexical));
  } catch {
    return false;
  }
}

/** 输入给法二选一：base64 字符串，或工作目录内真实文件路径。 */
export function resolveInputSource(value: unknown, field: string, tooLargeCode: string): ResolvedInput {
  if (typeof value !== 'string' || !value.trim()) {
    throw new EdcBuildError('INPUT_EMPTY', `${field} 必填：应为 base64 字符串或工作目录内文件路径`);
  }
  const raw = value.trim();
  // base64 字母表含 /，不能只看分隔符；先按 base64 形状识别，但同名真实文件仍走路径。
  if (looksLikeBase64(raw) && !existingWorkspacePath(raw)) {
    return { bytes: decodeInput(raw, tooLargeCode) };
  }
  const { absolutePath, fileName } = resolveWorkspaceFile(raw);
  // P-30：先 stat 大小再读盘——超限文件不整读进内存（fail-closed），避免先付出完整 IO 代价。
  const size = statSync(absolutePath).size;
  if (size > MAX_INPUT_BYTES) {
    throw new EdcBuildError(tooLargeCode, `输入文件 ${size} 字节，超出 ${MAX_INPUT_BYTES}`);
  }
  const bytes = readFileSync(absolutePath);
  return { bytes, fileName };
}

/** 解析 base 目录内的路径（目录或文件可不存在，向上找最近存在祖先做 realpath 防符号链接逃逸）。 */
export function resolveWithinDirectory(base: string, ref: string, code: string): string {
  let realBase: string;
  try {
    realBase = realpathSync(base);
  } catch {
    throw new EdcBuildError(code);
  }
  const resolved = resolvePath(realBase, ref);
  let realResolved: string;
  try {
    realResolved = realpathSync(resolved);
  } catch {
    let ancestor = resolved;
    const tail: string[] = [];
    for (;;) {
      const parent = resolvePath(ancestor, '..');
      if (parent === ancestor) throw new EdcBuildError(code);
      tail.unshift(basename(ancestor));
      ancestor = parent;
      try {
        realResolved = resolvePath(realpathSync(ancestor), ...tail);
        break;
      } catch {
        // 继续向上找存在祖先。
      }
    }
  }
  const prefix = realBase.endsWith(sep) ? realBase : realBase + sep;
  if (realResolved !== realBase && !realResolved.startsWith(prefix)) throw new EdcBuildError(code);
  return realResolved;
}
