/** 归集好的用量上报逐条 POST 到控制面的 ENT-07 上报端点；结果按状态码归类，遇错不中断。
 *  零依赖，不落盘；fetch 可注入，便于离线测试。 */

/** 逐条提交上报。
 *
 *  @param options baseUrl 控制面根地址；workId 归属工作（路径段）；runId / roleId 给出时
 *  覆盖记录里的同名字段（显式归因优先于归集缺省）；reports 归集输出；fetchImpl 可注入。
 *  @returns results 每条 { reportId, modelId, outcome, status?, body? }；outcome 取
 *  'inserted'(201) / 'same'(200) / 'conflict'(409) / 'error'（其余状态码或请求本身失败，
 *  带状态码与响应体或错误信息前 200 字符）。counts 为四类计数。 */
export async function submitReports({ baseUrl, workId, runId, roleId, reports, fetchImpl = fetch }) {
  const results = [];
  const counts = { inserted: 0, same: 0, conflict: 0, error: 0 };
  for (const report of reports) {
    const body = { ...report };
    delete body.requestIds;
    if (runId !== undefined) body.runId = runId;
    if (roleId !== undefined) body.roleId = roleId;
    let entry;
    try {
      const response = await fetchImpl(`${baseUrl}/api/usage/works/${encodeURIComponent(workId)}/reports`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      const text = await response.text();
      if (response.status === 201) entry = { reportId: body.reportId, modelId: body.modelId, outcome: 'inserted' };
      else if (response.status === 200) entry = { reportId: body.reportId, modelId: body.modelId, outcome: 'same' };
      else if (response.status === 409) entry = { reportId: body.reportId, modelId: body.modelId, outcome: 'conflict' };
      else {
        entry = {
          reportId: body.reportId,
          modelId: body.modelId,
          outcome: 'error',
          status: response.status,
          body: text.slice(0, 200),
        };
      }
    } catch (error) {
      entry = {
        reportId: body.reportId,
        modelId: body.modelId,
        outcome: 'error',
        status: null,
        body: String(error && error.message !== undefined ? error.message : error).slice(0, 200),
      };
    }
    counts[entry.outcome] += 1;
    results.push(entry);
  }
  return { results, counts };
}
