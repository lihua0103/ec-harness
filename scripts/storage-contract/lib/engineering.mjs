// 专属 Linux 临时集群，只为工程重演提供租约证明，不生成 plan receipt 或参考基线。
import { join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { requireLinuxDrillPg } from '../../lib/linux-drill-pg.mjs';
import { CONTRACTS as control } from '../contracts/control.mjs';
import { CONTRACTS as knowledge } from '../contracts/knowledge.mjs';

const root = fileURLToPath(new URL('../../../', import.meta.url));
export const ENGINEERING_FLAG = '--engineering-pg';
export const CONTRACT_SCHEMA = 'dsh.engineering-control-pg/1';
export const KNOWLEDGE_CONTRACT_SCHEMA = 'dsh.engineering-knowledge-pg/1';

export function engineeringScope(adapter = 'control-pg') {
  const { runId, operation } = requireLinuxDrillPg(); // 同时核实启动器创建的输出目录及其 inode。
  const allowed = adapter === 'knowledge-pg' ? operation === 'knowledge'
    : adapter === 'control-pg' && ['control', 'upgrade', 'rollback'].includes(operation);
  if (!allowed) throw new Error('当前工程租约不允许该存储验证');
  return { runId, operation, dir: resolve(root, process.env.CLINICAL_DRILL_OUT) };
}

export function checkDrillArgs(argv, operation) {
  if (!argv.includes(ENGINEERING_FLAG)) {
    if (Object.keys(process.env).some(key => key.startsWith('CLINICAL_DRILL_')))
      throw new Error('工程租约不得运行正式验证入口');
    return { args: argv };
  }
  const adapter = operation === 'contract' && argv.includes('knowledge-pg') ? 'knowledge-pg' : 'control-pg';
  return validateDrillArgs(argv, operation, engineeringScope(adapter));
}

/** 只做参数白名单比对，真实入口须先用 engineeringScope 核验活租约。 */
export function validateDrillArgs(argv, operation, { runId, dir, operation: scope }) {
  const upgrade = operation === 'upgrade';
  const args = argv.filter(x => x !== ENGINEERING_FLAG);
  const rollback = args.includes('--rollback-contract');
  const isKnowledge = scope === 'knowledge';
  const adapter = isKnowledge ? 'knowledge-pg' : 'control-pg';
  const schema = isKnowledge ? KNOWLEDGE_CONTRACT_SCHEMA : CONTRACT_SCHEMA;
  const valid = upgrade
    ? args[0] === '--receipt' && (args.length === 2 || (args.length === 3 && args[2] === '--rollback-contract'))
    : operation === 'contract' && args.length === 4 && args[0] === '--adapter' && args[1] === adapter && args[2] === '--out';
  const files = upgrade
    ? (scope === (rollback ? 'rollback' : 'upgrade') ? [scope + '.json'] : [])
    : scope === 'control' || isKnowledge ? [scope + '.json']
    : scope === 'rollback' ? ['contract-before.json', 'contract-restored.json']
    : scope === 'upgrade' ? ['contract-before.json'] : [];
  const target = args[upgrade ? 1 : 3];
  const allowedPath = file => target === join(dir, file) ||
    (process.cwd() === resolve(root) && target === relative(root, join(dir, file)));
  if (!valid || argv.length !== args.length + 1 || !files.some(allowedPath)) {
    throw new Error('工程演练只允许固定的完整步骤和独立输出，禁止子集、正式回执或参考结果更新');
  }
  return { args, drill: { runId, dir, adapter, schema } };
}

/** 原始探针与判定行都要核对，避免 Map 按 ID 合并后掩盖重复行或合成行。 */
function allPassed(rows, contracts, expected) {
  if (!Array.isArray(rows) || contracts.length !== expected || rows.length !== expected) return false;
  const passed = new Set(rows.filter(row => row?.status === 'PASS' && !row.synthetic).map(row => row.id));
  return passed.size === expected && contracts.every(contract => passed.has(contract.id));
}
export const allControlContractsPassed = rows => allPassed(rows, control, 26);
export const allKnowledgeContractsPassed = rows => allPassed(rows, knowledge, 19);
