/** 行级安全登记对账（STG-12）：登记表 × 新建空库实测表清单 → 违例清单。
 *  库里有表没登记、登记了不存在的表、启用了行级安全却没有负测、未启用又没写原因，
 *  任一情况 ok=false（调用方据此把对应合同判 ERROR）。
 *  negativeTests 以仓库根为基准的相对路径，用 existsSync 只读核对文件是否存在；
 *  绝对路径或跳出仓库根的路径一律判违例（否则「负测路径」可以指向任何磁盘文件，等于假路径）。 */
import { existsSync, realpathSync, statSync } from 'node:fs';
import { dirname, isAbsolute, relative, resolve, win32 } from 'node:path';
import { fileURLToPath } from 'node:url';

/** 仓库根（registry-check.mjs 位于 scripts/storage-contract/rls/ 下，向上三级）。 */
const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');

/** 负测路径必须是仓库内相对路径：非空字符串、不是绝对路径、解析后不跳出仓库根。 */
function isRepoRelativePath(value) {
  if (typeof value !== 'string' || value.trim() === '') return false;
  // 同一登记表在 Linux 和 Windows 上都必须有效。盘符相对、UNC、设备路径均不能登记。
  if (value !== value.trim() || value.includes('\0') || isAbsolute(value) ||
      win32.parse(value).root || value.includes(':') || value.split(/[\\/]/).includes('..')) return false;
  const resolved = resolve(REPO_ROOT, value);
  const inside = relative(REPO_ROOT, resolved);
  if (!inside || inside.startsWith('..') || isAbsolute(inside)) return false;
  if (!existsSync(resolved)) return true; // 缺失归入 NEGATIVE_TEST_FILE_MISSING。
  try {
    const target = relative(realpathSync(REPO_ROOT), realpathSync(resolved));
    return !!target && !target.startsWith('..') && !isAbsolute(target) && statSync(resolved).isFile();
  } catch { return false; }
}

/**
 * 纯核对：entries 为登记条目数组（{ table, rls, reason? | negativeTests? }），
 * actualTables 为新建空库实测的用户表名数组（PG 建库后查系统目录；原 SQLite 用 sqlite_master）。
 * 返回 { ok, violations }，每条违例是 { table, rule, detail }；
 * 规则码：TABLE_UNREGISTERED / ENTRY_STALE / ENABLED_WITHOUT_NEGATIVE_TEST /
 * NEGATIVE_TEST_PATH_INVALID / DISABLED_WITHOUT_REASON / NEGATIVE_TEST_FILE_MISSING /
 * DUPLICATE_ENTRY / ENTRY_INVALID。
 */
export function checkRlsRegistry(entries, actualTables) {
  const violations = [];
  const actual = new Set(actualTables);
  const seen = new Set();
  for (const entryItem of entries ?? []) {
    const table = typeof entryItem?.table === 'string' && entryItem.table.trim() !== '' ? entryItem.table : null;
    if (table === null) {
      violations.push({ table: '(表名缺失)', rule: 'ENTRY_INVALID', detail: 'table 必须是非空字符串' });
      continue;
    }
    if (typeof entryItem.rls !== 'boolean') {
      violations.push({ table, rule: 'ENTRY_INVALID', detail: 'rls 必须是布尔值' });
      continue;
    }
    if (seen.has(table)) {
      violations.push({ table, rule: 'DUPLICATE_ENTRY', detail: '同一表名在登记表里出现多条' });
      continue;
    }
    seen.add(table);
    if (!actual.has(table)) {
      violations.push({ table, rule: 'ENTRY_STALE', detail: '登记的表在新建空库里不存在（表已改名或被移除）' });
      continue;
    }
    if (entryItem.rls) {
      const tests = entryItem.negativeTests;
      if (!Array.isArray(tests) || tests.length === 0) {
        violations.push({ table, rule: 'ENABLED_WITHOUT_NEGATIVE_TEST', detail: '启用了行级安全但没有跨租户读写被拒的负测文件' });
        continue;
      }
      const invalidPaths = tests.filter((path) => !isRepoRelativePath(path));
      if (invalidPaths.length > 0) {
        violations.push({
          table,
          rule: 'NEGATIVE_TEST_PATH_INVALID',
          detail: `负测路径必须是仓库内的相对路径（不得是绝对路径或跳出仓库根）：${invalidPaths.join(', ')}`,
        });
        continue;
      }
      const missing = tests.filter((path) => !existsSync(resolve(REPO_ROOT, path)));
      if (missing.length > 0) {
        violations.push({ table, rule: 'NEGATIVE_TEST_FILE_MISSING', detail: `负测文件缺失：${missing.join(', ')}` });
      }
    } else if (typeof entryItem.reason !== 'string' || entryItem.reason.trim() === '') {
      violations.push({ table, rule: 'DISABLED_WITHOUT_REASON', detail: '未启用行级安全但没有写明原因' });
    }
  }
  for (const table of actual) {
    if (!seen.has(table)) {
      violations.push({ table, rule: 'TABLE_UNREGISTERED', detail: '新建空库里有这张用户表，登记表没有登记' });
    }
  }
  return { ok: violations.length === 0, violations };
}
