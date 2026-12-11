// 场景结果打印与 JSON 报告落盘：报告只含路径、计数与结果对象，不含凭据与密钥内容。
import fs from 'node:fs'
import path from 'node:path'

// 契约：汇总场景结果为 total/pass/fail/notRun 与退出码（全部 PASS 为 0，否则 1）。
export function summarizeResults(results) {
  const pass = results.filter((result) => result.status === 'PASS').length
  const fail = results.filter((result) => result.status === 'FAIL').length
  const notRun = results.filter((result) => result.status === 'NOT_RUN').length
  const allPass = results.length > 0 && fail === 0 && notRun === 0
  return { total: results.length, pass, fail, notRun, exitCode: allPass ? 0 : 1 }
}

// 契约：逐条打印场景结果与汇总行，返回汇总对象（logger 可注入，默认 console.log）。
export function printResults(results, logger = console.log) {
  const summary = summarizeResults(results)
  for (const result of results) {
    logger(`${result.id} [${result.status}] ${result.title}`)
    logger(`    期望：${result.expected}`)
    logger(`    实际：${result.observed}${result.notes ? ` ｜ 备注：${result.notes}` : ''}`)
  }
  logger(`汇总：共 ${summary.total} 个场景，PASS=${summary.pass} FAIL=${summary.fail} NOT_RUN=${summary.notRun}`)
  return summary
}

// 契约：把报告内容写成 JSON 文件（目录不存在则创建），返回写入路径。
export function writeReport(outPath, payload) {
  fs.mkdirSync(path.dirname(outPath), { recursive: true })
  fs.writeFileSync(outPath, JSON.stringify(payload, null, 2), 'utf8')
  return outPath
}

// 契约：组装 JSON 报告内容（结果、汇总、环境元信息）；元信息只取路径与默认发布指针，绝不含凭据。
export function buildReportPayload(results, meta) {
  return {
    generatedAt: new Date().toISOString(),
    summary: summarizeResults(results),
    environment: {
      keep: meta?.keep === true,
      rootDir: meta?.rootDir ?? null,
      deploymentDir: meta?.deploymentDir ?? null,
      controlStore: meta?.controlStore ?? null,
      defaultRelease: meta?.defaultRelease ?? null,
      note: '报告不含凭据；临时凭据只存在于临时目录文件中，接口响应中的密钥字段已打码',
    },
    results,
  }
}
