#!/usr/bin/env node
// 角色卡经验验证套件：对全量 ROLE_CARDS_V2 运行确定性检查（字典成员、必备字段、标准覆盖与
// 已核实规则、检查清单、完成判据、经验档位），为全部通过检查的卡签发与内容摘要绑定的验证回执，
// 写入 packages/platform-knowledge/src/role-cards/receipts.v1.ts。任何卡未通过即退出码 1（不签半成品）。
// 用法：node scripts/role-card-validation-suite.mjs [--check]
import { writeFileSync, readFileSync, existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const LIB = join(ROOT, 'packages', 'platform-knowledge', 'lib', 'role-cards', 'index.js');
const OUT = join(ROOT, 'packages', 'platform-knowledge', 'src', 'role-cards', 'receipts.v1.ts');

if (!existsSync(LIB)) {
  console.error(`角色卡库未构建：${LIB}（先在 packages/platform-knowledge 运行 build.mjs）`);
  process.exit(1);
}
const mod = await import(pathToFileURL(LIB).href);
const check = process.argv.includes('--check');
const validatedAt = process.env.ROLE_CARD_VALIDATED_AT ?? new Date().toISOString();
const receipts = [];
const failures = [];
for (const card of mod.ROLE_CARDS_V2) {
  const result = mod.validateRoleCardExperience(card);
  if (!result.ok) {
    failures.push(`${card.id}: ${result.problems.join(',')}`);
    continue;
  }
  const receipt = mod.createRoleCardValidationReceipt(card, { validatedAt });
  if (!receipt) {
    failures.push(`${card.id}: receipt-not-issued`);
    continue;
  }
  receipts.push(receipt);
}
if (failures.length > 0) {
  for (const line of failures) console.error(`FAIL ${line}`);
  process.exit(1);
}
const generated = `/** 角色卡验证回执数据（由 scripts/role-card-validation-suite.mjs 对 ROLE_CARDS_V2 运行确定性检查签发）。\n *  修改角色卡内容后必须重新运行该脚本刷新回执；未刷新时回执摘要不符，授权侧拒绝生产使用。 */\nimport type { RoleCardValidationReceipt } from './role-card-validation.js';\n\nexport const ROLE_CARD_VALIDATION_RECEIPTS: readonly RoleCardValidationReceipt[] = Object.freeze(${JSON.stringify(receipts, null, 2)} as readonly RoleCardValidationReceipt[]);\n`;
if (check) {
  const existing = existsSync(OUT) ? readFileSync(OUT, 'utf8') : '';
  const normalize = (text) => text.replace(/"validatedAt": "[^"]+"/g, '"validatedAt": "<ts>"').trim();
  if (normalize(existing) !== normalize(generated)) {
    console.error('角色卡验证回执与当前角色卡不一致：请运行 node scripts/role-card-validation-suite.mjs 刷新');
    process.exit(1);
  }
  console.log(`role-card validation receipts ok: ${receipts.length}/${mod.ROLE_CARDS_V2.length}`);
} else {
  writeFileSync(OUT, generated);
  console.log(`role-card validation receipts written: ${receipts.length}/${mod.ROLE_CARDS_V2.length} -> ${OUT}`);
}
