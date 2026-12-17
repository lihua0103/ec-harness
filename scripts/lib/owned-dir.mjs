// 归属标记目录守卫：只允许删除「本脚本自己建的、带 .owned-dir.json 归属标记」的目录。
// 纯函数模块，不 import 仓库内其他模块；prepareOwnedDir 负责建/重建，isOwnedDir 只读判断。
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

export const OWNED_DIR_MARKER = '.owned-dir.json';

export class OwnedDirError extends Error {
  constructor(message) {
    super(message);
    this.name = 'OwnedDirError';
    this.code = 'OWNED_DIR_REFUSED';
  }
}

/** 读归属标记：文件缺失或不是合法 JSON 都返回 null，归属差异留给调用方区分。 */
function readMarker(dir) {
  const markerPath = join(dir, OWNED_DIR_MARKER);
  if (!existsSync(markerPath)) return null;
  try {
    return JSON.parse(readFileSync(markerPath, 'utf8'));
  } catch {
    return null;
  }
}

export function isOwnedDir(dir, owner) {
  if (!existsSync(dir) || !statSync(dir).isDirectory()) return false;
  const marker = readMarker(dir);
  return marker !== null && marker.owner === owner;
}

export function prepareOwnedDir(dir, { owner, recreate = true } = {}) {
  dir = resolve(dir);
  // 文件系统根没有父目录可归属，直接拒绝，防止守卫被误用到根路径上。
  if (dirname(dir) === dir) throw new OwnedDirError(`路径 ${dir} 是文件系统根，拒绝处理`);
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, OWNED_DIR_MARKER), `${JSON.stringify({ owner, createdAt: new Date().toISOString() }, null, 2)}\n`);
    return { dir, created: true };
  }
  if (!statSync(dir).isDirectory()) {
    throw new OwnedDirError(`路径 ${dir} 是普通文件而非目录，拒绝处理，请人工确认后换 --out 或手动处理`);
  }
  const marker = readMarker(dir);
  const found = marker === null ? '无归属标记' : `owner=${marker.owner ?? '（缺失）'}`;
  if (marker === null || marker.owner !== owner) {
    throw new OwnedDirError(`目录 ${dir} 不归本脚本所有（${found}），拒绝删除，请人工确认后换 --out 或手动处理`);
  }
  if (recreate) {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, OWNED_DIR_MARKER), `${JSON.stringify({ owner, createdAt: new Date().toISOString() }, null, 2)}\n`);
    return { dir, created: true };
  }
  return { dir, created: false };
}
