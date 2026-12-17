// ENT-07 对账三态演练用例：等额自报 → RECONCILED、外部来源不等额 → DISCREPANCY、
// 期望清单含未上报来源 → UNKNOWN。口径照 packages/platform-control/tests/
// http-usage-report-submit.test.ts 的三个对账用例（换算契约见 usage-report-adapter.ts：
// 'metering-proxy' / '*-metering' 两侧同值，其余来源只有 reportedUsage、实耗按 0 计）。
// 零依赖，request 注入式（method, path, body) → { status, json }，便于离线测试。

// 契约：runReconcileCases({ request, workId }) → { cases, allMatched }。cases 每项
// { name, expectedStatus, actualStatus, httpStatus, body, matched }，body 是响应原文（已打码由
// request 侧负责）；导入侧已有 metering-proxy 一条（token 34/32），用例按顺序执行、共享同一 Work。
export async function runReconcileCases({ request, workId }) {
  const cases = []
  const post = (path, body) => request('POST', path, body)

  // 用例 A：等额自报。导入侧 metering-proxy 即计量口径（两侧同值 66），期望 RECONCILED。
  const a = await post(`/api/usage/works/${encodeURIComponent(workId)}/reconcile`, {
    expectedSources: ['metering-proxy'],
  })
  cases.push({
    name: 'reconciled-equal-usage',
    expectedStatus: 'RECONCILED',
    actualStatus: a.json?.status ?? null,
    httpStatus: a.status,
    body: a.json,
    matched: a.status === 200 && a.json?.status === 'RECONCILED',
  })

  // 用例 B：外部来源 gateway 自称 200（160+40），我方计量实测 66 → DISCREPANCY。
  const submit = await post(`/api/usage/works/${encodeURIComponent(workId)}/reports`, {
    reportId: 'ent07-drill-gateway-1',
    source: 'gateway',
    roleId: 'clinical.dm',
    modelId: 'deepseek-flash',
    completeness: 'COMPLETE',
    payload: { metrics: { tokens: { input: 160, output: 40 } } },
  })
  const b = await post(`/api/usage/works/${encodeURIComponent(workId)}/reconcile`, {
    expectedSources: ['gateway', 'metering-proxy'],
  })
  cases.push({
    name: 'discrepancy-unequal-usage',
    expectedStatus: 'DISCREPANCY',
    actualStatus: b.json?.status ?? null,
    httpStatus: b.status,
    body: b.json,
    submit: { httpStatus: submit.status, body: submit.json },
    matched: b.status === 200 && b.json?.status === 'DISCREPANCY',
  })

  // 用例 C：期望清单含从未上报的 ledger → UNKNOWN 且 missingSources 含它。
  const c = await post(`/api/usage/works/${encodeURIComponent(workId)}/reconcile`, {
    expectedSources: ['gateway', 'metering-proxy', 'ledger'],
  })
  cases.push({
    name: 'unknown-missing-source',
    expectedStatus: 'UNKNOWN',
    actualStatus: c.json?.status ?? null,
    httpStatus: c.status,
    body: c.json,
    matched: c.status === 200 && c.json?.status === 'UNKNOWN'
      && Array.isArray(c.json?.missingSources) && c.json.missingSources.includes('ledger'),
  })

  return { cases, allMatched: cases.every((item) => item.matched === true) }
}
