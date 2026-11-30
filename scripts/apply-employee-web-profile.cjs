// 员工 Web profile 装配（单侧栏架构 2026-11-21 · ADR-0003 2026-11-25 修订 · D10 2026-11-26 冻结）：
// 把 `packages/platform-workbench/employee-web.patch.yml` 的行幂等合并进目标 profile 的 cordis.patch.yml
// 用户层，或在 --rollback 时移除；--check 只校验目标 profile 是否已含预期行，不改写。
// 用法：
//   node scripts/apply-employee-web-profile.cjs --profile <DSH_HOME>/profiles/employee
//   node scripts/apply-employee-web-profile.cjs --profile <DSH_HOME>/profiles/employee --check
//   node scripts/apply-employee-web-profile.cjs --profile <DSH_HOME>/profiles/employee --rollback
// 治理 disabled 行以 employee-web.patch.yml 为唯一来源（D10 冻结集合），本脚本不再复制一份清单；
// 改行集合必须同时改 patch 文件与 packages/platform-workbench/tests/host-profile-rows.test.ts 断言。
// profile 的 cordis.patch.yml 缺失时创建（用户层 outrank bundle 层的 patch 行；--check 不创建）。
// 运行时由脚本再生成的 patch 文件（如 .runtime 下的同步产物）不要手改——优先用 --patch 叠加。
const { readFileSync, writeFileSync, existsSync, mkdirSync } = require('node:fs');
const { resolve } = require('node:path');

const args = process.argv.slice(2);
const arg = (name) => {
  const index = args.indexOf(`--${name}`);
  return index >= 0 ? args[index + 1] : undefined;
};
const profile = arg('profile');
if (!profile) {
  console.error(
    'Usage: node scripts/apply-employee-web-profile.cjs --profile <DSH_HOME>/profiles/employee [--check | --rollback]',
  );
  process.exit(1);
}
const rollback = args.includes('--rollback');
const check = args.includes('--check');
if (rollback && check) {
  console.error('--check and --rollback are mutually exclusive');
  process.exit(1);
}

// D10：员工宿主的治理行契约以 patch 文件为唯一来源。
const PATCH_FILE = resolve(__dirname, '..', 'packages', 'platform-workbench', 'employee-web.patch.yml');
const GOVERNANCE_DISABLED = (() => {
  const text = readFileSync(PATCH_FILE, 'utf8').replace(/\r\n/g, '\n');
  const rows = text.split('\n');
  const ids = [];
  for (let i = 0; i < rows.length; i++) {
    const id = /^\s*-\s+id:\s*(\S+)\s*$/.exec(rows[i]);
    if (id && /^\s*disabled:\s*true\s*$/.test(rows[i + 1] ?? '') && !ids.includes(id[1])) ids.push(id[1]);
  }
  if (ids.length === 0) throw new Error(`no governance disabled rows found in ${PATCH_FILE}`);
  return ids;
})();

// 工作台插入行 + 各 disabled 行；每行以 id 在用户层定位，重复应用幂等。
const WORKBENCH_INSERT = [
  '- insert:',
  '    - id: ec-platform-workbench',
  '      name: "@ec-clinical/platform-workbench"',
];

const patchPath = resolve(profile, 'cordis.patch.yml');
const linesOf = (text) => text.replace(/\r\n/g, '\n').split('\n');
const hasWorkbench = (source) => source.some((line) => line.trim() === '- id: ec-platform-workbench');
// --check 用：insert 行必须带企业包名，缺名字不算已装配。
const hasWorkbenchName = (source) =>
  source.some(
    (line, index) =>
      line.trim() === '- id: ec-platform-workbench' &&
      /name:\s*['"]@ec-clinical\/platform-workbench['"]/.test(source[index + 1] ?? ''),
  );
const hasDisabled = (source, id) => {
  for (let i = 0; i < source.length; i++) {
    if (source[i].trim() === `- id: ${id}`) {
      const next = source[i + 1] ?? '';
      if (/^\s*disabled:\s*true\s*$/.test(next)) return true;
    }
  }
  return false;
};

if (check) {
  if (!existsSync(patchPath)) {
    console.error(`check: ${patchPath} missing — apply the profile first (run without --check)`);
    process.exit(1);
  }
  const lines = linesOf(readFileSync(patchPath, 'utf8'));
  const missing = [];
  if (!hasWorkbenchName(lines)) missing.push('insert ec-platform-workbench (@ec-clinical/platform-workbench)');
  for (const id of GOVERNANCE_DISABLED) if (!hasDisabled(lines, id)) missing.push(`disabled ${id}`);
  if (missing.length > 0) {
    console.error(`check: ${patchPath} is missing ${missing.length} expected row(s):`);
    for (const item of missing) console.error(`  - ${item}`);
    process.exit(1);
  }
  console.log(`check: ok — workbench insert + ${GOVERNANCE_DISABLED.length}/${GOVERNANCE_DISABLED.length} governance disabled rows → ${patchPath}`);
  process.exit(0);
}

if (!existsSync(profile)) mkdirSync(profile, { recursive: true });
const existing = existsSync(patchPath) ? readFileSync(patchPath, 'utf8') : '';
const lines = existing.length > 0 ? linesOf(existing) : [];

if (rollback) {
  let changed = false;
  // 移除本脚本写入的 disabled 行（仅当其 disabled: true 紧跟 id 行）。
  for (const id of GOVERNANCE_DISABLED) {
    for (let i = 0; i < lines.length; i++) {
      if (lines[i].trim() === `- id: ${id}` && /^\s*disabled:\s*true\s*$/.test(lines[i + 1] ?? '')) {
        lines.splice(i, 2);
        changed = true;
        break;
      }
    }
  }
  // 移除本脚本写入的 workbench 插入条目；企业导航以 priority -1 遮蔽默认侧栏，只恢复 disabled
  // 行还不够——insert 行不移除，默认侧栏不会真正回到员工界面。
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].trim() === '- id: ec-platform-workbench') {
      const entryLines = /^\s*- id: /.test(lines[i]) ? 2 : 2; // id 行 + 紧随的 name 行
      lines.splice(i, entryLines);
      changed = true;
      // insert 行下没有剩余条目时一并移除（- insert: 的下一行不再以 "- " 开头）。
      const insertIndex = lines.findIndex((line) => line.trim() === '- insert:');
      if (insertIndex >= 0 && !/^\s*-\s/.test(lines[insertIndex + 1] ?? '')) {
        lines.splice(insertIndex, 1);
      }
      break;
    }
  }
  writeFileSync(patchPath, `${lines.join('\n').replace(/\n+$/, '')}\n`);
  console.log(`rollback: governance disabled ${changed ? 'removed' : 'not present'}, workbench insert removed if present → ${patchPath}`);
  process.exit(0);
}

let changed = false;
if (!hasWorkbench(lines)) {
  if (lines.length > 0 && lines[lines.length - 1].trim() !== '') lines.push('');
  lines.push(...WORKBENCH_INSERT);
  changed = true;
}
for (const id of GOVERNANCE_DISABLED) {
  if (!hasDisabled(lines, id)) {
    lines.push(`- id: ${id}`, '  disabled: true');
    changed = true;
  }
}
if (!changed) {
  console.log(`already applied: ${patchPath}`);
  process.exit(0);
}
writeFileSync(patchPath, `${lines.join('\n').replace(/\n+$/, '')}\n`);
console.log(`applied: workbench insert ${hasWorkbench(lines) ? '✓' : '✗'}, governance disabled ${GOVERNANCE_DISABLED.filter((id) => hasDisabled(lines, id)).length}/${GOVERNANCE_DISABLED.length} → ${patchPath}`);