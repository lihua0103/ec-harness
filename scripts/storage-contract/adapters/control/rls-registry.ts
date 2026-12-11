/** CTL-RLS-01 探针（STG-12）：控制面行级安全登记表与新建空库的用户表清单双向对账。
 *  无违例 PASS；有违例 ERROR——登记面与实现不一致说明登记表失真，探针不下 GAP 结论。 */
import { checkRlsRegistry } from '../../rls/registry-check.mjs';
import { freshControlTables } from '../../rls/fresh-tables.ts';
import { RLS_REGISTRY } from '../../rls/registry.mjs';
import { runProbeAsync, type ContractResult } from './support.ts';

/** 跑 CTL-RLS-01：新建临时空库取表清单 → 与登记表对账（登记数/实际表数/启用数进 evidence）。 */
export async function runRlsRegistry(): Promise<ContractResult[]> {
  return [
    await runProbeAsync('CTL-RLS-01', async () => {
      const entries = RLS_REGISTRY.control;
      const actual = await freshControlTables();
      const { ok, violations } = checkRlsRegistry(entries, actual);
      const enabled = entries.filter((entryItem) => entryItem.rls).length;
      const observed = ok
        ? `登记 ${entries.length} 条与新建空库 ${actual.length} 张用户表一一对应，无违例`
        : `${violations.length} 处违例：${violations.map((v) => `${v.rule}(${v.table})`).join('、').slice(0, 300)}`;
      return {
        id: 'CTL-RLS-01',
        status: ok ? 'PASS' : 'ERROR',
        observed,
        evidence: `登记数 ${entries.length} / 实际表数 ${actual.length} / 启用行级安全 ${enabled}；对账规则见 rls/registry-check.mjs`,
      };
    }),
  ];
}
