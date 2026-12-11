// store-authority-check.mjs —— STG-10 校验入口，只做接线：解析参数、读 JSON、
// 调用 scripts/lib/store-authority-rules.mjs 的规则（checkRegistry / checkLayout）、
// 打印 findings、设置退出码。校验规则本体都在 lib 里，本文件不重复实现。
//
// 用法（在仓库根执行）：
//   node scripts/store-authority-check.mjs
//       校验默认登记表 evidence/wp-02/store-authorities.json（相对仓库根）。
//   node scripts/store-authority-check.mjs --registry <json 路径>
//       校验指定登记表。
//   node scripts/store-authority-check.mjs --registry <json> --layout <json>
//       追加校验现状布局。布局格式：
//         { "services": [ { "name": "<服务名>", "storePath": "<绝对路径或文件名>" } ],
//           "storeFiles": [ "<绝对路径或文件名>", ... ] }
//       每个服务的库按文件名必须是登记表里该类的权威且 writable===true；
//       storeFiles 出现登记表没有的 .sqlite 文件判为「未登记的库文件」。
//
// 登记表里 authority/writable 为 null 表示「由项目负责人决定，尚未决定」；未决被如实列为
// PENDING 并令退出码为 1。输出每条规则一行 PASS/FAIL/PENDING 加原因，
// 最后一行 STORE_AUTHORITY_CHECK_EXIT=<0|1>。只用 Node 内置模块。
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { checkLayout, checkRegistry } from './lib/store-authority-rules.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const DEFAULT_REGISTRY_PATH = resolve(here, '..', 'evidence', 'wp-02', 'store-authorities.json');

/** 打印 findings（每条一行：级别对齐 + 规则号 + 原因），据全部 PASS 与否设退出码并打末行标记。 */
const report = (findings) => {
  for (const f of findings) console.log(`${f.level.padEnd(7)} ${f.rule}  ${f.message}`);
  const exit = findings.every((f) => f.level === 'PASS') ? 0 : 1;
  console.log(`STORE_AUTHORITY_CHECK_EXIT=${exit}`);
  process.exitCode = exit;
};

/** 仅当本文件是被直接执行的模块时为真（Windows 路径经 pathToFileURL 归一后比较）。 */
function isDirectlyExecuted() {
  try {
    return process.argv[1] ? import.meta.url === pathToFileURL(process.argv[1]).href : false;
  } catch {
    return false;
  }
}

if (isDirectlyExecuted()) {
  const args = process.argv.slice(2);
  const opt = (name) => {
    const index = args.indexOf(name);
    return index >= 0 && args[index + 1] ? args[index + 1] : undefined;
  };
  const registryArg = opt('--registry');
  const layoutArg = opt('--layout');
  const registryPath = registryArg ? resolve(process.cwd(), registryArg) : DEFAULT_REGISTRY_PATH;

  const findings = [];
  let registry = null;
  try {
    registry = JSON.parse(readFileSync(registryPath, 'utf8'));
  } catch (error) {
    findings.push({ rule: 'REGISTRY', level: 'FAIL', message: `无法读取登记表 ${registryPath}：${error.message}` });
  }
  if (registry) findings.push(...checkRegistry(registry).findings);
  if (registry && layoutArg) {
    try {
      const layout = JSON.parse(readFileSync(resolve(process.cwd(), layoutArg), 'utf8'));
      findings.push(...checkLayout(registry, layout).findings);
    } catch (error) {
      findings.push({ rule: 'LAYOUT', level: 'FAIL', message: `无法读取布局 ${layoutArg}：${error.message}` });
    }
  }
  report(findings);
}
