/** STG-08 行级安全静态对账（不连库）：pg/control-schema.sql 里带 org_id 列的控制面表，必须
 *  全部登记在 pg/rls-policies.sql 的租户表数组（tenant_tables，建 tenant_isolation 策略）或
 *  全局表数组（global_tables，写明暂不按租户分行的原因）。新增带 org_id 的表漏登记即在此
 *  失败，不再等连库探针才发现；并单断 recall_requests 在租户数组里（W4 召回消费按租户事务）。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const controlSchemaSql = readFileSync(join(import.meta.dirname, '..', 'pg', 'control-schema.sql'), 'utf8');
const rlsPoliciesSql = readFileSync(join(import.meta.dirname, '..', 'pg', 'rls-policies.sql'), 'utf8');

/** 解析 rls-policies.sql 里具名 text[] 数组的字符串字面量元素（表名清单）。 */
const rlsArrayTables = (arrayName: string): string[] => {
  const match = rlsPoliciesSql.match(new RegExp(`${arrayName}\\s+text\\[\\]\\s*:=\\s*array\\[([\\s\\S]*?)\\];`));
  assert.ok(match !== null, `rls-policies.sql 缺少 ${arrayName} 数组`);
  return [...match[1].matchAll(/'([a-zA-Z0-9_]+)'/g)].map((item) => item[1]);
};

/** 解析 control-schema.sql 里带 org_id 列的表：CREATE TABLE IF NOT EXISTS <名>(…org_id…) 按
 *  括号配平取表体（列定义行首为 org_id 才算，注释行不算），另收 ALTER TABLE … ADD COLUMN
 *  IF NOT EXISTS org_id 的存量补列。 */
const controlSchemaOrgIdTables = (): string[] => {
  const tables = new Set<string>();
  for (const match of controlSchemaSql.matchAll(/CREATE TABLE IF NOT EXISTS (\w+)\s*\(/g)) {
    const bodyStart = match.index + match[0].length;
    let depth = 1;
    let cursor = bodyStart;
    while (depth > 0 && cursor < controlSchemaSql.length) {
      const char = controlSchemaSql[cursor];
      if (char === '(') depth += 1;
      else if (char === ')') depth -= 1;
      cursor += 1;
    }
    const body = controlSchemaSql.slice(bodyStart, cursor - 1);
    if (/^[ \t]*org_id[ \t]/m.test(body)) tables.add(match[1]);
  }
  for (const match of controlSchemaSql.matchAll(/ALTER TABLE (\w+) ADD COLUMN IF NOT EXISTS org_id\b/g)) {
    tables.add(match[1]);
  }
  return [...tables].sort();
};

test('STG-08 静态对账：control-schema 带 org_id 列的表都在 rls-policies 租户/全局数组登记', () => {
  const tenantTables = new Set(rlsArrayTables('tenant_tables'));
  const globalTables = new Set(rlsArrayTables('global_tables'));
  const orgIdTables = controlSchemaOrgIdTables();
  assert.ok(orgIdTables.length > 0, 'control-schema.sql 应解析出带 org_id 列的表');
  const unregistered = orgIdTables.filter((table) => !tenantTables.has(table) && !globalTables.has(table));
  assert.deepEqual(
    unregistered,
    [],
    `带 org_id 列的表未登记行级策略（既不在 tenant_tables 也不在 global_tables）：${unregistered.join(', ')}`,
  );
});

test('STG-08/W4：recall_requests 登记在租户表数组（消费拍须走租户事务）', () => {
  assert.ok(
    rlsArrayTables('tenant_tables').includes('recall_requests'),
    'recall_requests 必须在 rls-policies.sql 的 tenant_tables 数组里',
  );
});
