// scan.mjs —— 文本扫描：在生成侧源码（plugins/*/src、packages/*/src）与 scripts/ 里，
// 逐行找对评阅侧资产文件名、以及 fixtures/ 下 blind 路径的字符串引用。
// 这里只做匹配，不持有允许清单；判允许与否是 judge.mjs 的事。
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { extname, join, relative, sep } from 'node:path';
import { REVIEWER_ASSET_NAME_PATTERNS } from './assets.mjs';

const SCAN_EXTENSIONS = new Set(['.ts', '.tsx', '.js', '.mjs', '.cjs']);
const SCAN_SKIP_DIR_NAMES = new Set(['lib', 'node_modules', 'tests']);

// blind 路径匹配：fixtures/ 前缀后跟非空白、非引号、非全角括号等字符，直到 blind；
// 遇 CJK 标点（如「（合成）」）即截断，避免把表格单元格里的整行吞进来。
const BLIND_PATH_REGEX = new RegExp('fixtures/[^\\s\'"`()（）【】,，、;；]*blind');

function toPosixPath(value) {
  return value.split(sep).join('/');
}

function fileNameTokenRegex(pattern) {
  return new RegExp(`[A-Za-z0-9_.-]*${pattern}[A-Za-z0-9_.-]*`);
}

/** 契约：对一段源码逐行匹配评阅侧资产引用，返回去重后的 { file, line, asset }（line 为 1 起行号）。 */
function matchLines(relativeFile, text) {
  const hits = [];
  const lines = text.split('\n');
  lines.forEach((line, lineIndex) => {
    const matchedTokens = new Set();
    const blindMatch = line.match(BLIND_PATH_REGEX);
    if (blindMatch) matchedTokens.add(blindMatch[0]);
    for (const pattern of REVIEWER_ASSET_NAME_PATTERNS) {
      const tokenMatch = line.match(fileNameTokenRegex(pattern));
      if (tokenMatch) matchedTokens.add(tokenMatch[0]);
    }
    for (const asset of matchedTokens) {
      hits.push({ file: relativeFile, line: lineIndex + 1, asset });
    }
  });
  return hits;
}

function collectFiles(dir, files) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (SCAN_SKIP_DIR_NAMES.has(entry.name)) continue;
      collectFiles(join(dir, entry.name), files);
    } else if (entry.isFile() && SCAN_EXTENSIONS.has(extname(entry.name))) {
      files.push(join(dir, entry.name));
    }
  }
}

/** 契约：扫描一个目录树（跳过 lib/node_modules/tests），返回其中全部评阅侧资产引用。 */
function scanDirectory(scanRoot, repoRoot) {
  if (!existsSync(scanRoot)) return [];
  const files = [];
  collectFiles(scanRoot, files);
  const hits = [];
  for (const file of files) {
    let text;
    try {
      text = readFileSync(file, 'utf8');
    } catch {
      continue;
    }
    hits.push(...matchLines(toPosixPath(relative(repoRoot, file)), text));
  }
  return hits;
}

/** 契约：扫描 plugins 与 packages 各包的 src 源码，返回对评阅侧资产的引用（生成侧一律禁止引用）。 */
export function scanGenerationSide(root) {
  const hits = [];
  for (const groupName of ['plugins', 'packages']) {
    const groupDir = join(root, groupName);
    if (!existsSync(groupDir)) continue;
    for (const entry of readdirSync(groupDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      hits.push(...scanDirectory(join(groupDir, entry.name, 'src'), root));
    }
  }
  return hits;
}

/** 契约：扫描 scripts/（跳过 lib/node_modules），返回对评阅侧资产的引用，供 judge 与允许清单比对。 */
export function scanScripts(root) {
  return scanDirectory(join(root, 'scripts'), root);
}
