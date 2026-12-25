/** 项目登记、输入/草稿/人工 ALS 定位：只读文件系统，不写文件、不发请求。 */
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

/** 评分侧人工 ALS：2-ALS 下唯一工作簿；缺失/歧义返回原因码，由调用方裁决。 */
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

/** 生成轮草稿目录：<项目目录>/workspace-edc/4-EDC-BUILD/edc-build。 */
export function draftDirectoryOf(workspaceEdc) {
  return join(workspaceEdc, '4-EDC-BUILD', 'edc-build');
}

function roundPattern(roundId) {
  const escaped = String(roundId).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(^|[._-])${escaped}([._-]|$)`);
}

/** 草稿文件名（去 .xml）是否带本轮 roundId 标记。 */
export function draftXmlMatchesRound(name, roundId) {
  if (typeof roundId !== 'string' || !roundId.trim()) return false;
  return roundPattern(roundId.trim()).test(name.replace(/\.xml$/i, ''));
}

function xmlEntriesOf(dir, acceptName) {
  if (!existsSync(dir)) return [];
  let names;
  try {
    names = readdirSync(dir).filter((name) => /\.xml$/i.test(name) && !name.startsWith('~$'));
  } catch {
    return [];
  }
  const entries = [];
  for (const name of names) {
    if (!acceptName(name)) continue;
    const path = join(dir, name);
    try {
      const stat = statSync(path);
      if (stat.isFile()) entries.push({ path, name, mtimeMs: stat.mtimeMs });
    } catch {
      // 单个文件不可读时跳过。
    }
  }
  return entries;
}

/** 找本轮草稿：只认 <draftDir>/<roundId>/ 子目录或文件名带 roundId 的 xml，按 mtime 取最新；不回退旧轮。 */
export function latestDraftXml(draftDir, roundId) {
  if (typeof roundId !== 'string' || !roundId.trim()) return null;
  const round = roundId.trim();
  const entries = [
    ...xmlEntriesOf(join(draftDir, round), () => true),
    ...xmlEntriesOf(draftDir, (name) => draftXmlMatchesRound(name, round)),
  ];
  if (entries.length === 0) return null;
  entries.sort((left, right) => right.mtimeMs - left.mtimeMs || right.name.localeCompare(left.name));
  return entries[0].path;
}

/** 定位本轮草稿：先查本轮文件名/子目录，再查本轮 comparison 摘要记录的草稿路径；不回退到旧轮文件。 */
export function locateRoundDraft({ workspaceEdc, roundId }) {
  const draftDir = draftDirectoryOf(workspaceEdc);
  const summaryPath = join(workspaceEdc, '4-EDC-BUILD', 'comparison', String(roundId ?? ''), 'build-round-summary.json');
  const roundXml = latestDraftXml(draftDir, roundId);
  if (roundXml) return { path: roundXml, source: 'round-xml', draftDir, summaryPath };
  if (existsSync(summaryPath)) {
    try {
      const summary = JSON.parse(readFileSync(summaryPath, 'utf8'));
      const recorded = typeof summary?.draft?.path === 'string' ? summary.draft.path
        : typeof summary?.draftPath === 'string' ? summary.draftPath : null;
      if (recorded && existsSync(recorded) && isRealFile(recorded)) {
        return { path: recorded, source: 'build-summary', draftDir, summaryPath };
      }
    } catch {
      // 摘要畸形时视为本轮无草稿。
    }
  }
  return { path: null, source: null, draftDir, summaryPath };
}
