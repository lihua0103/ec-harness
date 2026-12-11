/** WB-07 运行诊断纯内核：按状态、临床角色、项目计数，并列最近失败原因。
 *
 *  只做聚合，不读库、不写库、无副作用；各维度按 key 升序，没有数据时给空数组。
 *  recentFailures 只收当前状态为 FAILED 且带 failureCode 的 Run（失败后重跑成功的 Run
 *  不再列入），按时间新的在前，最多 20 条；时间取该 Run 的最后更新时刻 updatedAt。
 */

/** 参与诊断的 Run 事实：只取聚合需要的列，failureCode 缺省表示未记录失败原因。 */
export interface DiagnosisRun {
  readonly runId: string;
  readonly workId: string;
  readonly state: string;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly failureCode?: string | null;
}

/** 诊断结果：三个维度的计数与最近失败原因。 */
export interface RunDiagnosis {
  generatedAt: string;
  byState: Array<{ key: string; count: number }>;
  byRole: Array<{ key: string; count: number }>;
  byProject: Array<{ key: string; count: number }>;
  recentFailures: Array<{ runId: string; at: string; code: string }>;
}

/** recentFailures 的条数上限。 */
const RECENT_FAILURE_LIMIT = 20;

/** 按 key 计数后升序展开。 */
function countsToSorted(counts: Map<string, number>): Array<{ key: string; count: number }> {
  return [...counts.entries()]
    .map(([key, count]) => ({ key, count }))
    .sort((left, right) => left.key.localeCompare(right.key));
}

/** 失败状态的 Run 状态取值。 */
const FAILED_STATE = 'FAILED';

/** 按状态、临床角色、项目计数并列最近失败原因。
 *
 *  角色或项目归属查不到时该 Run 不计入对应维度（如实缺项，不猜）；
 *  时间相同时按 runId 升序保序，保证同一输入结果稳定。
 *
 *  @param input Run 事实、Work→项目与 Run→角色归属、生成时间（缺省取当前时刻）。
 *  @returns 三个维度的计数与最多 20 条最近失败原因。不抛异常。 */
export function diagnoseRuns(input: {
  runs: readonly DiagnosisRun[];
  projectOf(workId: string): string | undefined;
  roleOf(run: DiagnosisRun): string | undefined;
  now?: string;
}): RunDiagnosis {
  const byStateCounts = new Map<string, number>();
  const byRoleCounts = new Map<string, number>();
  const byProjectCounts = new Map<string, number>();
  const failures: Array<{ runId: string; at: string; code: string }> = [];

  for (const run of input.runs) {
    byStateCounts.set(run.state, (byStateCounts.get(run.state) ?? 0) + 1);
    const roleId = input.roleOf(run);
    if (roleId !== undefined) byRoleCounts.set(roleId, (byRoleCounts.get(roleId) ?? 0) + 1);
    const projectId = input.projectOf(run.workId);
    if (projectId !== undefined) byProjectCounts.set(projectId, (byProjectCounts.get(projectId) ?? 0) + 1);
    const code = run.failureCode;
    if (run.state === FAILED_STATE && typeof code === 'string' && code.length > 0) {
      failures.push({ runId: run.runId, at: run.updatedAt, code });
    }
  }

  failures.sort((left, right) => (left.at === right.at
    ? left.runId.localeCompare(right.runId)
    : right.at.localeCompare(left.at)));

  return {
    generatedAt: input.now ?? new Date().toISOString(),
    byState: countsToSorted(byStateCounts),
    byRole: countsToSorted(byRoleCounts),
    byProject: countsToSorted(byProjectCounts),
    recentFailures: failures.slice(0, RECENT_FAILURE_LIMIT),
  };
}
