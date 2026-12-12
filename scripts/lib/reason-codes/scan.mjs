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
// Run 失败/未知事件：{ type: 'fail' | 'unknown', reason: '…' }（runs.apply 的原因码字面量）。
const FAIL_EVENT = /\btype\s*:\s*(['"])(?:fail|unknown)\1/;
const REASON_KEY = /\breason\s*:/;
const CODE_QUOTED = /(['"])([A-Z][A-Z0-9_]+)\1/g;
/** 取 reason 的值表达式原文：从 reason: 之后走到同层的 , 或 }（引号内的分隔符不算）。
 *  模板串里的三元/拼接也算同一个值，因此其中出现的码全部收进清单。 */
function reasonSegment(text, start) {
  let quote = '';
  let depth = 0;
  let out = '';
  for (let i = start; i < text.length; i += 1) {
    const ch = text[i];
    if (quote !== '') {
      out += ch;
      if (ch === '\\') {
        out += text[i + 1] ?? '';
        i += 1;
      } else if (ch === quote) {
        quote = '';
      }
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      quote = ch;
      out += ch;
      continue;
    }
    if (ch === '{') {
      depth += 1;
      out += ch;
      continue;
    }
    if (ch === '}') {
      if (depth === 0) break;
      depth -= 1;
      out += ch;
      continue;
    }
    if (ch === ',' && depth === 0) break;
    out += ch;
  }
  return out;
}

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
    // FAL-14：Run 失败/未知事件的 reason 值（含跨行对象与模板串里的三元分支）。
    const event = FAIL_EVENT.exec(line);
    if (event !== null) {
      const window = lines.slice(index, index + 4).join('\n');
      const at = window.search(REASON_KEY);
      if (at >= 0) {
        const keyLength = REASON_KEY.exec(window.slice(at))[0].length;
        const segment = reasonSegment(window, at + keyLength);
        for (const match of segment.matchAll(CODE_QUOTED)) {
          const code = match[2];
          if (!CODE_SHAPE.test(code)) continue;
          const lineOffset = window.slice(0, at + match.index).split('\n').length - 1;
          out.push({ code, file: relativeFile, line: index + 1 + lineOffset, form: 'run-failure-reason' });
        }
      }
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
  // 同一位置可能被多种写法命中（同一字面量既是 code 属性又是失败原因），按位置去重。
  const seen = new Set();
  return results.filter((item) => {
    const key = `${item.code}\u0000${item.file}\u0000${item.line}\u0000${item.form}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}
