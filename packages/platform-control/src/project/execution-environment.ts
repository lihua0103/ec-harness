/** WB-08：执行环境事实（执行目录 / 执行节点 / 隔离方式）。
 *
 *  数据来源：已登记工作空间的执行目录（`executionDirectoryOf`，执行主机实际路径优先）；
 *  执行节点取本进程主机名；隔离方式取自 isolation_evidence 的三项取证结论——三项全 PASS 才
 *  如实报「已取证隔离」，缺项或未取证时明说未验证，不用「已隔离」掩盖缺口。 */
import { hostname } from 'node:os';
import { join } from 'node:path';
import { executionDirectoryOf, outputDirectoryOf } from '../projects.js';
import type { WorkspaceRecord } from '../store.js';
import type { IsolationEvidenceItem } from '../isolation/isolation-evidence.js';

export interface ExecutionEnvironmentFacts {
  projectId: string | null;
  executionDirectory: string | null;
  node: string | null;
  isolation: string | null;
}

/** WB-08 run 级执行环境事实：执行节点、执行位置、工作目录、资料引用、输出路径五项。
 *  位置是执行主机实际看到的路径（执行目录优先）；输出路径是该 Run 自己的输出子目录；
 *  资料引用是创建时冻结的输入工件类型标签（不含正文与路径）。缺工作空间如实为 null。 */
export interface RunEnvironmentFacts {
  node: string;
  location: string | null;
  workDirectory: string | null;
  materialReferences: readonly string[];
  outputPath: string | null;
}

/** 从 Run 记录计算 run 级展示事实：纯派生，不做授权（授权由读口完成）；
 *  客户端传入的路径不参与计算，因此不可能改变结果（承接 FR-03）。 */
export function runEnvironmentFactsOf(record: {
  runId: string;
  workspace?: WorkspaceRecord;
  inputManifest?: { artifacts?: readonly string[] };
}): RunEnvironmentFacts {
  const workspace = record.workspace;
  return {
    node: hostname(),
    location: workspace === undefined ? null : executionDirectoryOf(workspace),
    workDirectory: workspace === undefined ? null : workspace.directory,
    materialReferences: record.inputManifest?.artifacts ?? [],
    outputPath: workspace === undefined ? null : join(outputDirectoryOf(workspace), record.runId),
  };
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
