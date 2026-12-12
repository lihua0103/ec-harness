// FAL-14 失败原因码扫描：只识别两种登记过的写法（Error 构造第一参数、对象字面量 code/faultCode
// 属性），不把普通大写单词、枚举常量或无下划线短串算作码。
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';

const CODE_EXTENSIONS = new Set(['.ts', '.tsx', '.js', '.mjs', '.cjs']);
const SKIPPED_DIRECTORIES = new Set(['lib', 'node_modules', 'tests']);
// 码形状：全大写字母/数字，至少一个下划线，首段至少两个字符（如 LEDGER_SCOPE_DENIED）。
const CODE_SHAPE = /^[A-Z][A-Z0-9]+(_[A-Z0-9]+)+$/;
// Error 构造第一参数：new XxxError('…')，含裸 new Error('…')；构造名单独校验。
const ERROR_FIRST_ARGUMENT = /\bnew\s+([A-Za-z_$][\w$]*)\s*\(\s*(['"])([A-Z][A-Z0-9_]*)\2/g;
// 对象字面量 code 属性：code: '…' 或 code: "…"；异常目录用 faultCode: '…' 登记同一个码。
const CODE_PROPERTY = /\b(?:faultCode|code)\s*:\s*(['"])([A-Z][A-Z0-9_]*)\1/g;

/** 构造名以 Error 结尾才视为错误构造（排除 new URL/new Date 等非错误类型）。 */
function isErrorConstructor(name) {
  return /Error$/.test(name);
}

/** 递归收集目录下的目标扩展名文件；lib、node_modules、tests 目录整支跳过。 */
function collectSourceFiles(directory, out) {
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (SKIPPED_DIRECTORIES.has(entry.name)) continue;
      collectSourceFiles(path.join(directory, entry.name), out);
    } else if (entry.isFile() && CODE_EXTENSIONS.has(path.extname(entry.name))) {
      out.push(path.join(directory, entry.name));
    }
  }
}

/** 逐行提取单个文件中两种写法里的码；file 传入已折算好的 POSIX 相对路径。 */
function collectFromFile(file, relativeFile, out) {
  const lines = readFileSync(file, 'utf8').split(/\r?\n/);
  lines.forEach((line, index) => {
    for (const match of line.matchAll(ERROR_FIRST_ARGUMENT)) {
      const code = match[3];
      if (!CODE_SHAPE.test(code) || !isErrorConstructor(match[1])) continue;
      out.push({ code, file: relativeFile, line: index + 1, form: 'error-arg' });
    }
    for (const match of line.matchAll(CODE_PROPERTY)) {
      const code = match[2];
      if (!CODE_SHAPE.test(code)) continue;
      out.push({ code, file: relativeFile, line: index + 1, form: 'code-property' });
    }
  });
}

/** scanReasonCodes(root, dirs)：扫描每个 dir 下各包 src 目录的 .ts/.tsx/.js/.mjs/.cjs，
 *  返回按文件、行、码排序的 [{ code, file, line, form }]；file 为相对 root 的 POSIX 路径。 */
export function scanReasonCodes(root, dirs) {
  const results = [];
  for (const dir of dirs) {
    const groupDir = path.join(root, dir);
    if (!existsSync(groupDir)) continue;
    for (const entry of readdirSync(groupDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const srcDir = path.join(groupDir, entry.name, 'src');
      if (!existsSync(srcDir) || !statSync(srcDir).isDirectory()) continue;
      const files = [];
      collectSourceFiles(srcDir, files);
      for (const file of files) {
        const relativeFile = path.relative(root, file).split(path.sep).join('/');
        collectFromFile(file, relativeFile, results);
      }
    }
  }
  results.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line || a.code.localeCompare(b.code));
  return results;
}
