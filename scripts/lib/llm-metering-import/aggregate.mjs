/** 计量记录按模型归集：每个模型一组、一组一条上报记录；reportId 由 requestIds 确定性生成，
 *  同样输入必得同样 reportId。零依赖。 */
import { createHash } from 'node:crypto';

/** reportId = 'meter-' + sha256(排序后的 requestIds 以换行连接) 的前 16 个十六进制字符。
 *  S-12：组内全部记录缺 requestId 时退化为按 model/source/role 派生的确定性 id——同输入重导
 *  仍得同一 reportId（幂等），不同模型/来源不再共享同一常量 id 而互相 409 冲突吞掉整组记录。 */
const reportIdOf = (requestIds, fallbackKey) => requestIds.length > 0
  ? `meter-${createHash('sha256').update([...requestIds].sort().join('\n')).digest('hex').slice(0, 16)}`
  : `meter-${createHash('sha256').update(`empty\n${fallbackKey}`).digest('hex').slice(0, 16)}`;

/** 把计量记录按 model 归集成上报记录。
 *
 *  input / output 为组内非 null token 的和；组内任一条 token 为 null（或缺失）则整组
 *  completeness = 'PARTIAL'，该条不计入合计；serviceMs 为组内 durationMs 的整数平均
 *  （四舍五入），没有可平均的记录时为 0；failures 为 status ≥ 500 的条数。
 *  requestIds 原样带回（排序后），提交前由调用方剔除。
 *
 *  @param records 计量记录（来自 readNdjsonRecords）。
 *  @param options source 上报来源（缺省 'metering-proxy'）；roleId 缺省 'unattributed'。
 *  @returns 按 modelId 升序的上报记录数组。 */
export function aggregateMeteringRecords(records, { source = 'metering-proxy', roleId = 'unattributed' } = {}) {
  const groups = new Map();
  for (const record of records) {
    const model = typeof record.model === 'string' && record.model.length > 0 ? record.model : 'unknown';
    const group = groups.get(model) ?? {
      modelId: model,
      inputTokens: 0,
      outputTokens: 0,
      serviceMsSum: 0,
      serviceMsCount: 0,
      failures: 0,
      complete: true,
      requestIds: [],
    };
    if (typeof record.inputTokens !== 'number' || typeof record.outputTokens !== 'number') {
      group.complete = false;
    } else {
      group.inputTokens += record.inputTokens;
      group.outputTokens += record.outputTokens;
    }
    if (typeof record.durationMs === 'number') {
      group.serviceMsSum += record.durationMs;
      group.serviceMsCount += 1;
    }
    if (typeof record.status === 'number' && record.status >= 500) group.failures += 1;
    if (typeof record.requestId === 'string' && record.requestId.length > 0) group.requestIds.push(record.requestId);
    groups.set(model, group);
  }
  return [...groups.values()]
    .sort((left, right) => left.modelId.localeCompare(right.modelId))
    .map((group) => ({
      reportId: reportIdOf(group.requestIds, [group.modelId, source, roleId].join('\n')),
      runId: null,
      source,
      roleId,
      modelId: group.modelId,
      modelVersion: null,
      completeness: group.complete ? 'COMPLETE' : 'PARTIAL',
      payload: {
        metrics: {
          tokens: { input: group.inputTokens, output: group.outputTokens },
          serviceMs: group.serviceMsCount > 0 ? Math.round(group.serviceMsSum / group.serviceMsCount) : 0,
          failures: group.failures,
        },
      },
      requestIds: [...group.requestIds].sort(),
    }));
}
