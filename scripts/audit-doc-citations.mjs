// 文档引用核验：机械复核 Markdown 文档里的实现锚点、证据文件、设计出处与状态标签。
// 用法：node scripts/audit-doc-citations.mjs <doc.md> [<doc.md> ...]   （路径相对仓库根 cwd）
// 退出码：全部通过 0；任一失败 1；无参数打印本用法并退出 2。
// 引用格式（均指反引号内记号；围栏代码块 ```…``` 内的行全部跳过检查）：
//   1. 实现锚点 `路径.扩展名:行号` 或 `路径.扩展名:起行-止行`（扩展名限
//      ts/tsx/js/mjs/cjs/sql/json/md/yml/yaml/ps1）：文件必须存在，行号范围必须落在文件行数内（1 起）；
//      锚点后同一行（允许一个空格）紧跟「…」摘录时，摘录与被引用行文本（范围则拼接各行）两侧
//      做空白归一（去首尾空白、连续空白压成一个空格）后，摘录必须是子串，否则报「摘录不匹配」。
//   2. 证据文件：`evidence/` 开头且不匹配实现锚点格式的记号，文件必须存在。
//   3. 设计出处：sess_<uuid>（小写十六进制 8-4-4-4-12）必须属于下方 ALLOWED_SESSIONS，清单外报「未知会话」。
//   4. 状态标签：方括号内含【】或裸【…】且以六个状态词之一开头时，内容必须恰好等于
//      【已验收】/【已实现待验】/【未做】/【阻塞】/【沿用未复核】/【未复核】之一，带多余字报「状态标签不规范」。
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';

// 实现锚点记号：文件路径:行号 或 文件路径:起行-止行。
const ANCHOR_PATTERN = /^([A-Za-z0-9_./-]+\.(?:ts|tsx|js|mjs|cjs|sql|json|md|yml|yaml|ps1)):(\d+)(?:-(\d+))?$/;
// 设计出处会话号（全局匹配，逐行使用）。
const SESSION_PATTERN = /sess_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g;
// 允许被文档引用的设计会话清单；新增设计会话时在此登记。
const ALLOWED_SESSIONS = new Set([
  'sess_2d06f829-27a7-4d6a-93d1-3bcc2356426e',
  'sess_447f43d6-3b0a-4f29-ab23-4f5e07ead4a4',
  'sess_00f2d472-5c50-487e-afef-02af77e37e61',
  'sess_1e6e1ba9-a0a7-4178-a2e7-e7610b5d255d',
]);
// 六个规范状态标签；状态类内容以这些词开头时必须恰好等于对应的完整标签。
const STATUS_TAGS = ['已验收', '已实现待验', '未做', '阻塞', '沿用未复核', '未复核'];

// 空白归一：去首尾空白、连续空白压成一个空格。
const normalizeWhitespace = (text) => text.replace(/\s+/g, ' ').trim();

// 还原文档摘录里表格单元格的两种合法 Markdown 转义：`\|` 还原为 `|`，反斜杠加反引号还原为裸反引号。
const unescapeExcerpt = (text) => text.replace(/\\([|`])/g, '$1');

// 文本以六个状态词之一开头时返回该词，否则返回 null。
const leadingStatusWord = (text) => STATUS_TAGS.find((tag) => text.startsWith(tag)) ?? null;

// 提取一行里的反引号内记号，带记号结束位置（便于定位紧随其后的「…」摘录）。
function extractInlineCode(line) {
  return [...line.matchAll(/`([^`]+)`/g)].map((match) => ({
    token: match[1],
    end: match.index + match[0].length,
  }));
}

// 读文件为行数组；末尾换行产生的空尾元素不计入行数。
function readFileLines(filePath) {
  const lines = readFileSync(filePath, 'utf8').split('\n');
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
  return lines;
}

// 核对一个实现锚点的文件存在性与行号范围；通过时返回被引用的行数组与行号，失败时返回原因。
function checkAnchor(matched) {
  const file = matched[1];
  const start = Number(matched[2]);
  const end = matched[3] === undefined ? start : Number(matched[3]);
  const absolute = resolve(process.cwd(), file);
  if (!existsSync(absolute)) return { ok: false, reason: '文件不存在' };
  const fileLines = readFileLines(absolute);
  if (start < 1 || end < start || end > fileLines.length) {
    return { ok: false, reason: `行号越界（文件共 ${fileLines.length} 行）` };
  }
  return { ok: true, fileLines, start, end };
}

// 核对锚点之后（同一行、允许一个空格）是否紧跟「…」摘录；无摘录返回 null，
// 有摘录时返回摘录（空白归一后）是否为被引用行拼接文本的子串。
function checkExcerpt(rest, fileLines, start, end) {
  const excerpt = rest.match(/^ ?「([^」]*)」/);
  if (!excerpt) return null;
  const quoted = normalizeWhitespace(fileLines.slice(start - 1, end).join('\n'));
  const wanted = normalizeWhitespace(unescapeExcerpt(excerpt[1]));
  return wanted.length > 0 && quoted.includes(wanted);
}

// 核对一行的状态标签：方括号内含【】与裸【…】两种形态，多余字报不规范；返回失败项数组。
function checkStatusTags(line) {
  const issues = [];
  const covered = [];
  for (const match of line.matchAll(/\[([^\[\]]*)\]/g)) {
    const content = match[1].trim();
    if (!content.startsWith('【') || !content.endsWith('】')) continue;
    covered.push([match.index, match.index + match[0].length]);
    const word = leadingStatusWord(content.slice(1, -1));
    if (word && content !== `【${word}】`) {
      issues.push({ token: match[0], reason: `状态标签不规范（应为【${word}】）` });
    }
  }
  for (const match of line.matchAll(/【([^【】]*)】/g)) {
    const insideSquare = covered.some(([from, to]) => match.index >= from && match.index < to);
    if (insideSquare) continue;
    const word = leadingStatusWord(match[1]);
    if (word && match[1] !== word) {
      issues.push({ token: match[0], reason: `状态标签不规范（应为【${word}】）` });
    }
  }
  return issues;
}

// 核对单个文档：逐行（跳过围栏代码块）跑四类检查，返回各类计数与失败项清单。
function auditDoc(docPath) {
  const result = {
    docPath,
    anchorOk: 0,
    anchorFail: 0,
    excerptOk: 0,
    excerptFail: 0,
    evidenceOk: 0,
    evidenceFail: 0,
    unknownSessions: 0,
    badTags: 0,
    tagCounts: Object.fromEntries(STATUS_TAGS.map((tag) => [tag, 0])),
    failures: [],
  };
  const fail = (line, token, reason) => result.failures.push({ line, token, reason });
  let lines;
  try {
    lines = readFileLines(resolve(process.cwd(), docPath));
  } catch {
    fail(0, docPath, '文档不存在或不可读');
    return result;
  }
  let inFence = false;
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    if (line.trim().startsWith('```')) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    const lineNo = index + 1;
    for (const entry of extractInlineCode(line)) {
      const matched = entry.token.match(ANCHOR_PATTERN);
      if (matched) {
        const anchor = checkAnchor(matched);
        if (!anchor.ok) {
          result.anchorFail += 1;
          fail(lineNo, entry.token, anchor.reason);
          continue;
        }
        result.anchorOk += 1;
        const verdict = checkExcerpt(line.slice(entry.end), anchor.fileLines, anchor.start, anchor.end);
        if (verdict === null) continue;
        if (verdict) {
          result.excerptOk += 1;
        } else {
          result.excerptFail += 1;
          fail(lineNo, entry.token, '摘录不匹配');
        }
        continue;
      }
      if (entry.token.startsWith('evidence/')) {
        if (existsSync(resolve(process.cwd(), entry.token))) {
          result.evidenceOk += 1;
        } else {
          result.evidenceFail += 1;
          fail(lineNo, entry.token, '证据文件不存在');
        }
      }
    }
    for (const match of line.matchAll(SESSION_PATTERN)) {
      if (!ALLOWED_SESSIONS.has(match[0])) {
        result.unknownSessions += 1;
        fail(lineNo, match[0], '未知会话（不在允许清单）');
      }
    }
    for (const issue of checkStatusTags(line)) {
      result.badTags += 1;
      fail(lineNo, issue.token, issue.reason);
    }
    for (const tag of STATUS_TAGS) {
      result.tagCounts[tag] += line.split(`【${tag}】`).length - 1;
    }
  }
  return result;
}

// 打印单个文档的核验报告段：各类计数、六个状态标签计数与逐条失败项。
function printReport(result) {
  console.log(`== ${result.docPath}`);
  console.log(`锚点: OK ${result.anchorOk} / 失败 ${result.anchorFail}`);
  console.log(`摘录: OK ${result.excerptOk} / 失败 ${result.excerptFail}`);
  console.log(`证据文件: OK ${result.evidenceOk} / 失败 ${result.evidenceFail}`);
  console.log(`未知会话: ${result.unknownSessions}`);
  console.log(`不规范标签: ${result.badTags}`);
  const counts = STATUS_TAGS.map((tag) => `${tag}=${result.tagCounts[tag]}`).join(' ');
  console.log(`状态标签计数: ${counts}`);
  if (result.failures.length === 0) {
    console.log('失败项: 无');
    return;
  }
  console.log('失败项:');
  for (const item of result.failures) {
    console.log(`  行 ${item.line} ${item.token} — ${item.reason}`);
  }
}

const USAGE = '用法: node scripts/audit-doc-citations.mjs <doc.md> [<doc.md> ...]   （路径相对仓库根 cwd）';

// 入口只接线：解析参数 → 逐文档核验并打印报告 → 任一失败退出码 1，否则 0。
function main() {
  const docs = process.argv.slice(2);
  if (docs.length === 0) {
    console.error(USAGE);
    process.exit(2);
  }
  let failed = false;
  for (const doc of docs) {
    const result = auditDoc(doc);
    if (result.failures.length > 0) failed = true;
    printReport(result);
  }
  process.exit(failed ? 1 : 0);
}

main();
