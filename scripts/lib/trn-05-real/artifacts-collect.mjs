// TRN-05 产物落盘：逐个步骤 Run 调 GET /api/runs/:runId/artifacts 取清单，再用下载路由
// GET /api/runs/:runId/artifacts/<name>/download 存到本地并计算 sha256。下载是原始字节流，
// 不走打码封装（run-live 的 createRequest 会把 JSON 解掉）；名字按路径段逐段编码。
// 单个产物失败只记失败原文，不中断其余产物收集。
import fs from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'

// 契约：GET 一次原始 JSON（不打码），解析失败返回 null；仅供用量这类数值型读口使用。
export async function rawGetJson(baseUrl, requestPath) {
  const response = await fetch(baseUrl + requestPath)
  let json = null
  try {
    json = await response.json()
  } catch {
    json = null
  }
  return { status: response.status, json }
}

// 契约：把产物名转成安全的本地文件名：路径分隔符换成双下划线，其余保留（合成探针产物名可信）。
function localArtifactName(name) {
  return name.replace(/[/\\]/g, '__')
}

// 契约：sha256 摘要（十六进制）。
function sha256Of(filePath) {
  return createHash('sha256').update(fs.readFileSync(filePath)).digest('hex')
}

// 契约：下载一条 Run 的全部产物到 outDir/<runId>/ 下，返回清单：
// [{ runId, name, bytes, sha256, localPath, sourceDigest, mediaType }]（失败的条目带 error 字段）。
export async function collectRunArtifacts(api, baseUrl, runId, outDir, log = () => {}) {
  const manifest = []
  const listing = await api.getArtifacts(runId)
  const items = Array.isArray(listing.json?.items) ? listing.json.items : []
  const runDir = path.join(outDir, runId)
  fs.mkdirSync(runDir, { recursive: true })
  for (const item of items) {
    const name = typeof item?.name === 'string' ? item.name : null
    if (!name) {
      manifest.push({ runId, name: null, error: '产物条目缺 name' })
      continue
    }
    const encoded = name.split('/').map((segment) => encodeURIComponent(segment)).join('/')
    const downloadPath = `/api/runs/${encodeURIComponent(runId)}/artifacts/${encoded}/download`
    try {
      const response = await fetch(baseUrl + downloadPath)
      if (!response.ok) {
        manifest.push({ runId, name, error: `下载 HTTP ${response.status}` })
        continue
      }
      const buffer = Buffer.from(await response.arrayBuffer())
      const localPath = path.join(runDir, localArtifactName(name))
      fs.writeFileSync(localPath, buffer)
      manifest.push({
        runId,
        name,
        bytes: buffer.byteLength,
        sha256: sha256Of(localPath),
        localPath,
        sourceDigest: item?.digest ?? null,
        mediaType: item?.mediaType ?? null,
      })
    } catch (error) {
      manifest.push({ runId, name, error: error?.message ?? String(error) })
    }
  }
  log(`run ${runId} 产物 ${items.length} 项，落盘 ${manifest.filter((row) => !row.error).length} 项`)
  return { manifest, listingStatus: listing.status, itemCount: items.length }
}
