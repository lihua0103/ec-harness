/** 行级安全登记对账（STG-12）：登记表 × 新建空库实测表清单 → 违例清单。
 *  库里有表没登记、登记了不存在的表、启用了行级安全却没有负测、未启用又没写原因，
 *  任一情况 ok=false（调用方据此把对应合同判 ERROR）。
 *  negativeTests 以仓库根为基准的相对路径，用 existsSync 只读核对文件是否存在。 */
import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/** 仓库根（registry-check.mjs 位于 scripts/storage-contract/rls/ 下，向上三级）。 */
const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');

/**
 * 纯核对：entries 为登记条目数组（{ table, rls, reason? | negativeTests? }），
 * actualTables 为新建空库 sqlite_master 里的用户表名数组。
 * 返回 { ok, violations }，每条违例是 { table, rule, detail }；
 * 规则码：TABLE_UNREGISTERED / ENTRY_STALE / ENABLED_WITHOUT_NEGATIVE_TEST /
 * DISABLED_WITHOUT_REASON / NEGATIVE_TEST_FILE_MISSING / DUPLICATE_ENTRY / ENTRY_INVALID。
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
      const missing = tests.filter((path) => typeof path !== 'string' || !existsSync(resolve(REPO_ROOT, path)));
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
