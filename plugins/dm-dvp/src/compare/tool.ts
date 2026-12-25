/** dm_dvp_compare_round 工具处理：参数/路径边界校验后调用 compareRound。
 *  错误码统一 COMPARE_ 前缀；成功返回 {ok, code, metrics, files, notice}。 */
import { existsSync, mkdirSync, realpathSync, statSync } from 'node:fs';
import { basename, isAbsolute, relative, resolve as resolvePath, sep } from 'node:path';
import { DvpError } from '../parse.js';
import { compareRound, type CompareRoundFiles } from './index.js';
import { requireSafeId } from './manifest.js';
import type { OverallMetrics } from './types.js';

export const COMPARE_ROUND_TOOL_NAME = 'dm_dvp_compare_round';

export interface CompareRoundToolArgs {
  roundId?: unknown;
  runId?: unknown;
  baselinePath?: unknown;
  generatedPath?: unknown;
  outDir?: unknown;
}

export interface CompareRoundToolEnvelope {
  ok: boolean;
  code: string;
  metrics?: OverallMetrics;
  files?: CompareRoundFiles;
  detail?: string;
  notice: string;
}

const requireText = (value: unknown, field: string): string => {
  if (typeof value !== 'string' || !value.trim()) {
    throw new DvpError('COMPARE_ARGUMENT_INVALID', `${field} 必填且必须是非空字符串`);
  }
  return value;
};

const requireId = (value: unknown, field: string): string =>
  requireSafeId(value, field, 'COMPARE_ARGUMENT_INVALID');

/** 已存在的路径取真实路径；不存在的路径向上找最近存在祖先取 realpath 后拼回剩余段，
 *  防止「工作区内符号链接指向外部目录 + outDir 落在不存在的子路径」绕过字符串级 isWithin 边界。 */
export const canonicalPath = (target: string): string => {
  const resolved = resolvePath(target);
  if (existsSync(resolved)) {
    try {
      return realpathSync(resolved);
    } catch {
      return resolved;
    }
  }
  let ancestor = resolved;
  const tail: string[] = [];
  while (true) {
    const parent = resolvePath(ancestor, '..');
    if (parent === ancestor) return resolved;
    tail.unshift(basename(ancestor));
    ancestor = parent;
    if (existsSync(ancestor)) {
      try {
        return resolvePath(realpathSync(ancestor), ...tail);
      } catch {
        return resolved;
      }
    }
  }
};

export const isWithin = (parent: string, child: string): boolean => {
  const rel = relative(canonicalPath(parent), canonicalPath(child));
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
};

const assertXlsxFile = (label: string, rawPath: string, resolvedPath: string): void => {
  if (!/\.xlsx$/i.test(rawPath)) {
    throw new DvpError('COMPARE_NOT_XLSX', `${label} 必须是 .xlsx 文件：${rawPath}`);
  }
  if (!existsSync(resolvedPath)) {
    throw new DvpError('COMPARE_FILE_NOT_FOUND', `${label} 不存在：${rawPath}`);
  }
  let isFile = false;
  try {
    isFile = statSync(resolvedPath).isFile();
  } catch {
    isFile = false;
  }
  if (!isFile) {
    throw new DvpError('COMPARE_FILE_NOT_FOUND', `${label} 不是真实文件：${rawPath}`);
  }
};

/** 工具处理函数（同步）：校验参数与路径边界，调用 compareRound 并返回信封。 */
export function executeCompareRoundTool(args: CompareRoundToolArgs): CompareRoundToolEnvelope {
  const roundId = requireId(args.roundId, 'roundId');
  const runId = requireId(args.runId, 'runId');
  const baselineRaw = requireText(args.baselinePath, 'baselinePath');
  const generatedRaw = requireText(args.generatedPath, 'generatedPath');
  const outDirRaw = requireText(args.outDir, 'outDir');
  const cwd = process.cwd();
  const baselinePath = resolvePath(cwd, baselineRaw);
  const generatedPath = resolvePath(cwd, generatedRaw);
  const outDir = resolvePath(cwd, outDirRaw);

  if (!isWithin(cwd, baselinePath)) {
    throw new DvpError('COMPARE_PATH_OUTSIDE_WORKSPACE', 'baselinePath 解析为绝对路径后必须位于进程工作目录或其子目录内');
  }
  if (!isWithin(cwd, generatedPath)) {
    throw new DvpError('COMPARE_PATH_OUTSIDE_WORKSPACE', 'generatedPath 解析为绝对路径后必须位于进程工作目录或其子目录内');
  }
  if (!isWithin(cwd, outDir)) {
    throw new DvpError('COMPARE_PATH_OUTSIDE_WORKSPACE', 'outDir 解析为绝对路径后必须位于进程工作目录或其子目录内');
  }
  assertXlsxFile('baselinePath', baselineRaw, baselinePath);
  assertXlsxFile('generatedPath', generatedRaw, generatedPath);
  if (existsSync(outDir)) {
    let isDirectory = false;
    try {
      isDirectory = statSync(outDir).isDirectory();
    } catch {
      isDirectory = false;
    }
    if (!isDirectory) throw new DvpError('COMPARE_OUTDIR_INVALID', `outDir 不是目录：${outDirRaw}`);
  } else {
    try {
      mkdirSync(outDir, { recursive: true });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new DvpError('COMPARE_OUTDIR_INVALID', `outDir 创建失败：${message}`);
    }
  }
  // 目录创建后再以真实路径复核：recursive mkdir 可能穿过检查后才解析的符号链接（P-03 纵深）。
  if (!isWithin(cwd, outDir)) {
    throw new DvpError('COMPARE_PATH_OUTSIDE_WORKSPACE', 'outDir 真实路径必须位于进程工作目录或其子目录内');
  }

  let result;
  try {
    result = compareRound({ baselinePath, generatedPath, roundId, runId, outDir });
  } catch (error) {
    if (error instanceof DvpError) throw error;
    const message = error instanceof Error ? error.message : String(error);
    throw new DvpError('COMPARE_FAILED', message);
  }
  return {
    ok: true,
    code: 'OK',
    metrics: result.metrics,
    files: result.files,
    notice: '对照完成：差异集 manifest/capture/rules/归因模板与完整对照 Excel 已写入 outDir；attribution 初值全量 unclassified，逐条归因后再走沉淀。',
  };
}
