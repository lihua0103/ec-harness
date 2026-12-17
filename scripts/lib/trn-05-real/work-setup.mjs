// TRN-05 合成工单建立：与 run-live 的 setupWork 同一口径（建项目 → 登记工作空间 → 建工作），
// 再把 fixtures/s1-pilot/dvp/ 的合成夹具复制进工作空间目录，作为 dvp_check_sheet / check_rule_sheet
// 两类输入工件的实际内容来源。绝不读取 fixtures/s1-pilot/blind/（生成端禁读，见 MANIFEST.json）。
// 数据边界：夹具全部为合成内容；工作目标文案只描述编排事实，不含真实业务数据。
import fs from 'node:fs'
import path from 'node:path'
import { bindApi, createRequest, describeKeys } from '../run-live/api.mjs'

const PROJECT_NAME = 'TRN-05 真实模型探针项目'
const WORKSPACE_NAME = 'TRN-05 合成 DVP 工作目录'
const WORK_TITLE = 'TRN-05 合成 DVP 工单'
export const WORK_GOAL = '合成探针目标：基于工作空间内的合成 DVP 检查单与核查规则清单（fixtures/s1-pilot/dvp 合成夹具），产出 DVP 候选工作簿、规则诊断与用例候选，全部为合成数据。'

// 契约：把控制面根地址绑定成 api 对象；鉴权走 api-cli 的本地开发主体，无需请求头。
export function bindControlApi(baseUrl) {
  return bindApi(createRequest(baseUrl))
}

// 契约：复制夹具目录下的文件（不递归、不碰兄弟目录）到工作空间目录，返回复制后的文件名清单。
function copyFixturesIntoWorkspace(fixturesDir, workspaceDirectory) {
  const copied = []
  for (const name of fs.readdirSync(fixturesDir)) {
    const source = path.join(fixturesDir, name)
    if (!fs.statSync(source).isFile()) {
      continue
    }
    fs.copyFileSync(source, path.join(workspaceDirectory, name))
    copied.push(name)
  }
  if (copied.length === 0) {
    throw new Error(`夹具目录没有可复制的文件：${fixturesDir}`)
  }
  return copied
}

// 契约：建立合成 DVP 工单：建临时工作空间目录、复制合成夹具、建项目/工作空间/工单。
// appId/appVersion 取环境准备阶段已设好默认发布指针的那一组（与 run-live 同源，不再二次判定）。
// 任一步非 2xx 或缺 id 即抛错，错误消息只含键名与状态码，不含响应正文。
export async function createSyntheticWork(api, env, fixturesDir, log = () => {}) {
  if (!env.defaultRelease?.appId || !env.defaultRelease?.version) {
    throw new Error('环境缺少默认发布指针（appId/version），无法建工单')
  }
  const workspaceDirectory = path.join(env.rootDir, 'workspace')
  fs.mkdirSync(workspaceDirectory, { recursive: true })
  const copied = copyFixturesIntoWorkspace(fixturesDir, workspaceDirectory)
  log(`合成夹具已复制进工作空间：${copied.join(', ')}`)

  const projectResp = await api.createProject({ name: PROJECT_NAME })
  const projectId = projectResp.json?.projectId ?? projectResp.json?.id ?? null
  if (!projectId) {
    throw new Error(`创建项目失败 HTTP ${projectResp.status}（键名：${describeKeys(projectResp.json)}）`)
  }
  const workspaceResp = await api.registerWorkspace(projectId, { name: WORKSPACE_NAME, directory: workspaceDirectory })
  const workspaceId = workspaceResp.json?.workspaceId ?? workspaceResp.json?.id ?? null
  if (!workspaceId) {
    throw new Error(`登记工作空间失败 HTTP ${workspaceResp.status}（键名：${describeKeys(workspaceResp.json)}）`)
  }
  const workResp = await api.createWork({
    projectId,
    workspaceId,
    appId: env.defaultRelease.appId,
    appVersion: env.defaultRelease.version,
    title: WORK_TITLE,
    goal: WORK_GOAL,
  })
  const workId = workResp.json?.workId ?? workResp.json?.id ?? null
  if (!workId) {
    throw new Error(`创建工作失败 HTTP ${workResp.status}（键名：${describeKeys(workResp.json)}）`)
  }
  return {
    projectId,
    workspaceId,
    workId,
    appId: env.defaultRelease.appId,
    appVersion: env.defaultRelease.version,
    workspaceDirectory,
    goal: WORK_GOAL,
    fixturesCopied: copied,
  }
}
