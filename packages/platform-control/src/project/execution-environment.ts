/** WB-08：执行环境事实（执行目录 / 执行节点 / 隔离方式）。
 *
 *  数据来源：已登记工作空间的执行目录（`executionDirectoryOf`，执行主机实际路径优先）；
 *  执行节点取本进程主机名；隔离方式取自 isolation_evidence 的三项取证结论——三项全 PASS 才
 *  如实报「已取证隔离」，缺项或未取证时明说未验证，不用「已隔离」掩盖缺口。 */
import { hostname } from 'node:os';
import { executionDirectoryOf } from '../projects.js';
import type { WorkspaceRecord } from '../store.js';
import type { IsolationEvidenceItem } from '../isolation/isolation-evidence.js';

export interface ExecutionEnvironmentFacts {
  projectId: string | null;
  executionDirectory: string | null;
  node: string | null;
  isolation: string | null;
}

/** 从工作空间与隔离证据计算展示事实：目录取第一个工作空间的执行目录；没有工作空间为 null。 */
export function executionEnvironmentFacts(input: {
  projectId: string | null;
  workspaces: readonly WorkspaceRecord[];
  evidence: readonly IsolationEvidenceItem[];
}): ExecutionEnvironmentFacts {
  const workspace = input.workspaces[0];
  const isolation = input.evidence.length === 0
    ? 'UNVERIFIED: 未执行基线隔离取证'
    : input.evidence.every((item) => item.ok)
      ? `已取证：${input.evidence.map((item) => item.name).join(',')}`
      : `未通过：${input.evidence.filter((item) => !item.ok).map((item) => item.name).join(',')}`;
  return {
    projectId: input.projectId,
    executionDirectory: workspace === undefined ? null : executionDirectoryOf(workspace),
    node: hostname(),
    isolation,
  };
}
