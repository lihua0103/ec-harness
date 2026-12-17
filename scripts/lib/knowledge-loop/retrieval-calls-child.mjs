// KNW-23 检索调用账的只读子进程：知识权威与控制面 HTTP 都不暴露 knowledge_retrieval_calls，
// 这里用 pg 驱动直连只读（不构造 PgKnowledgeStore——其构造期写 knowledge_audit_meta 并申请写
// 租约），事务设 READ ONLY，按 Run 读回账本行（只 SELECT，不写任何表）。
// 用法：node scripts/lib/knowledge-loop/retrieval-calls-child.mjs <runId>
// 输出：单行 JSON { ok, runId, rows } 或 { ok: false, code, message }；退出码 0/1。
// 数据边界：连接串取 KNOWLEDGE_PG_URL/EC_CLINICAL_PG_URL（缺省即失败，绝不回落 5432/SQLite）；
// 输出只含标识与摘要（callId/runId/hits/时间戳），不含查询词与正文。
import { createRequire } from 'node:module'

// pg 驱动取控制面包自带的 node_modules（platform-knowledge 下无 pg，platform-control 下有）。
const { Client } = createRequire(import.meta.url)('../../../packages/platform-control/node_modules/pg')

const runId = process.argv[2]
if (!runId || /\s/.test(runId)) {
  console.log(JSON.stringify({ ok: false, code: 'RETRIEVAL_CHILD_RUNID_REQUIRED', message: '缺少 runId 参数' }))
  process.exit(1)
}
const connectionString = process.env.KNOWLEDGE_PG_URL ?? process.env.EC_CLINICAL_PG_URL
if (!connectionString) {
  console.log(JSON.stringify({ ok: false, code: 'KNOWLEDGE_LOOP_PG_REQUIRED', message: '缺少 KNOWLEDGE_PG_URL/EC_CLINICAL_PG_URL' }))
  process.exit(1)
}
let client = null
try {
  client = new Client({ connectionString })
  await client.connect()
  await client.query('BEGIN READ ONLY')
  const result = await client.query(
    'SELECT call_id, run_id, hits, created_at FROM knowledge_retrieval_calls WHERE run_id=$1 ORDER BY created_at',
    [runId],
  )
  await client.query('COMMIT')
  const rows = result.rows.map((row) => {
    let hits
    try {
      hits = JSON.parse(String(row.hits))
    } catch {
      hits = []
    }
    return {
      callId: String(row.call_id),
      runId: String(row.run_id),
      hits: Array.isArray(hits) ? hits : [],
      at: String(row.created_at),
    }
  })
  console.log(JSON.stringify({ ok: true, runId, rows }))
  process.exitCode = 0
} catch (error) {
  console.log(JSON.stringify({ ok: false, code: 'RETRIEVAL_CHILD_FAILED', message: error instanceof Error ? error.message : String(error) }))
  process.exitCode = 1
} finally {
  if (client !== null) {
    try {
      await client.end()
    } catch {
      // 关闭失败不影响已取回的账本行
    }
  }
}
