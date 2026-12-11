// 受控清单门禁入口：只做接线——build 扫描并写清单文件，check 重扫并判定后给出退出码。
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { collectRuntimeFiles, scanDirectScripts } from './lib/direct-scripts/scan.mjs';
import { judgeDirectScripts } from './lib/direct-scripts/judge.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const listPath = path.join(repoRoot, 'evidence', 'wp-01', 'direct-scripts-controlled-list.json');

// 只取当前 HEAD 提交号作为清单溯源信息；失败时写 UNKNOWN，不中断建账。
function gitHead() {
  const result = spawnSync('git', ['-c', 'core.quotepath=off', 'rev-parse', 'HEAD'], { cwd: repoRoot, encoding: 'utf8' });
  return result.status === 0 ? result.stdout.trim() : 'UNKNOWN';
}

// 全量扫描受跟踪脚本，逐条标注处置与风险（含删除语句为 high，其余为 medium），写入受控清单文件。
function build() {
  const entries = scanDirectScripts(repoRoot).map((script) => ({
    ...script,
    disposition: 'controlled-pending-removal',
    risk: script.hasDeleteStatement ? 'high' : 'medium',
  }));
  const list = { generatedAt: new Date().toISOString(), gitHead: gitHead(), entries };
  mkdirSync(path.dirname(listPath), { recursive: true });
  writeFileSync(listPath, `${JSON.stringify(list, null, 2)}\n`, 'utf8');
  const high = entries.filter((entry) => entry.risk === 'high').length;
  console.log(`direct-scripts registry build: 已写入 ${entries.length} 条受跟踪脚本（high 风险 ${high} 条）`);
  return true;
}

// 重扫当前工作区并对照清单判定：清单外新增、清单内消失、进入运行路径都算问题，打印并决定退出码。
function check() {
  if (!existsSync(listPath)) {
    console.error('direct-scripts registry check: FAIL — 受控清单缺失，先执行 node scripts/direct-scripts-registry.mjs build');
    return false;
  }
  const registry = JSON.parse(readFileSync(listPath, 'utf8')).entries ?? [];
  const scanResult = scanDirectScripts(repoRoot);
  const reachableFiles = collectRuntimeFiles(repoRoot, scanResult.map((script) => script.file));
  const { verdict, problems } = judgeDirectScripts(scanResult, registry, { reachableFiles });
  if (verdict === 'PASS') {
    console.log(`direct-scripts registry check: PASS（受跟踪脚本 ${scanResult.length} 个，清单 ${registry.length} 条，运行路径命中 ${reachableFiles.length} 个）`);
    return true;
  }
  for (const problem of problems) console.error(`direct-scripts registry check: FAIL — ${problem}`);
  return false;
}

const command = process.argv[2];
let ok = false;
if (command === 'build') ok = build();
else if (command === 'check') ok = check();
else console.error('用法：node scripts/direct-scripts-registry.mjs build|check');
process.exit(ok ? 0 : 1);
