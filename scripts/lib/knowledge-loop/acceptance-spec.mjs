// 操作者验收规格装载：读验收规格 JSON 及其引用的证据文件（键 = 规格里写的路径，
// 相对规格文件所在目录解析）。证据只读取与解析，不生成、不改写——不得为候选自动造规格或证据；
// sha256 由知识权威服务端按规范化 JSON 计算（HTTP 传输只带已解析文档，原始字节摘要不上 wire）。
import fs from 'node:fs'
import path from 'node:path'

// 契约：specPath 为验收规格 JSON 文件；返回 { spec, evidence: { documents } }，其两个键可直接作
// /acceptance/operator 请求体的 spec / evidence 字段。规格或证据文件缺失/非 JSON 抛错，由调用方
//（steps.mjs 的 ACCEPT 步）折算为步骤 FAIL，保留错误短文作证据。
export function loadAcceptanceSpec(specPath) {
  const spec = JSON.parse(fs.readFileSync(specPath, 'utf8'))
  const baseDir = path.dirname(specPath)
  const checks = Array.isArray(spec.checks) ? spec.checks : []
  const guards = Array.isArray(spec.guards) ? spec.guards : []
  const documents = {}
  for (const key of new Set([...checks, ...guards].map((check) => check?.evidence))) {
    if (typeof key !== 'string' || !key.trim()) {
      throw new Error(`KNOWLEDGE_ACCEPTANCE_EVIDENCE_INVALID: 证据键非法：${String(key)}`)
    }
    documents[key] = JSON.parse(fs.readFileSync(path.resolve(baseDir, key), 'utf8'))
  }
  return { spec, evidence: { documents } }
}
