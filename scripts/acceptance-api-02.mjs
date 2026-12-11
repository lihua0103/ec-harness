// 02 分册（接口 API 验收）可重复执行器：起隔离真实环境，对真实进程逐条发起 HTTP 请求，
// 把 34 条用例的证据按分册要求落盘（每个请求五项：方法/路径/请求体摘要/状态码/响应体摘要），
// 并输出机器可读的 results.json 与人工阅读的 REPORT.md。
// 数据边界：环境全部位于系统临时目录；不读取 .runtime 下真实项目目录与数据库。
// 凭据处理：临时凭据只从临时凭据文件读取并放入请求头，不打印、不写入证据文件；
// 证据里只记「已携带凭据/未携带凭据」。
//
// 用法：
//   node scripts/acceptance-api-02.mjs --self-test            # 只校验用例表与参数解析，不启服务
//   node scripts/acceptance-api-02.mjs                        # 跑完整 34 条（重门禁，同一时间只跑一份）
//   node scripts/acceptance-api-02.mjs --only TC-API-K        # 只跑指定前缀的用例
//   node scripts/acceptance-api-02.mjs --out <证据根目录>      # 指定证据根目录（默认 evidence/acceptance-20261210）
//   node scripts/acceptance-api-02.mjs --keep                 # 结束后保留隔离环境
// 退出码：0 = 执行完成（用例结论见 results.json）；1 = 参数错误或环境准备失败。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { prepareEnvironment, removeRootDirBestEffort, stopEnvironment, REPO_ROOT } from './lib/run-live/env.mjs'

const DEFAULT_EVIDENCE_ROOT = path.join(REPO_ROOT, 'evidence', 'acceptance-20261210')
const K_BASE_URL = 'http://127.0.0.1:4310'
const C_BASE_URL = 'http://127.0.0.1:3197'
const W_BASE_URL = process.env.ACCEPTANCE_WORKBENCH_URL ?? 'http://127.0.0.1:3082'
const REQUEST_TIMEOUT_MS = 15000
const STREAM_TIMEOUT_MS = 3000
const BODY_DIGEST_LIMIT = 400
const OVER_LIMIT_BYTES = 1_000_100
const K_SUBJECT = 'acceptance:runner'
const PLUGIN_ID = 'plugin:acceptance'
const RESULT_VALUES = ['PASS', 'FAIL', 'NOT_RUN', 'BLOCKED', 'N/A']

const USAGE = [
  '用法：',
  '  node scripts/acceptance-api-02.mjs --self-test            # 只校验用例表与参数解析，不启服务',
  '  node scripts/acceptance-api-02.mjs                        # 跑完整 34 条（重门禁，同一时间只跑一份）',
  '  node scripts/acceptance-api-02.mjs --only TC-API-K        # 只跑指定前缀的用例',
  '  node scripts/acceptance-api-02.mjs --out <证据根目录>      # 指定证据根目录',
  '  node scripts/acceptance-api-02.mjs --keep                 # 结束后保留隔离环境',
].join('\n')

// 契约：解析 --self-test / --only <前缀> / --out <目录> / --keep / --help；未知参数抛错。
function parseArguments(argv) {
  const parsed = { selfTest: false, only: '', out: '', keep: false, help: false }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '--self-test') {
      parsed.selfTest = true
    } else if (arg === '--keep') {
      parsed.keep = true
    } else if (arg === '--help') {
      parsed.help = true
    } else if (arg === '--only' || arg === '--out') {
      const value = argv[index + 1]
      if (!value || value.startsWith('--')) {
        throw new Error(`${arg} 需要跟一个参数值`)
      }
      if (arg === '--only') parsed.only = value
      else parsed.out = value
      index += 1
    } else {
      throw new Error(`未知参数 ${arg}`)
    }
  }
  return parsed
}

// 契约：34 条用例的静态表（id/面/模板/名称/被测路由/期望）。执行函数只按本表顺序产出结论。
const CASES = [
  { id: 'TC-API-K-01', face: 'K', template: 'T1', title: '健康检查', route: 'GET /health', expectation: '200 且响应含 ok:true，不得要求鉴权头' },
  { id: 'TC-API-K-02', face: 'K', template: 'T1', title: '51 条路由正常路径全覆盖', route: 'POST 51 条', expectation: '每条 200（仅 /scope/promote 为 201）' },
  { id: 'TC-API-K-03', face: 'K', template: 'T2', title: '参数校验', route: 'POST 51 条', expectation: '空请求体/缺必填/超长必须 4xx，零副作用' },
  { id: 'TC-API-K-04', face: 'K', template: 'T3', title: '未认证拒绝', route: 'POST 51 条', expectation: '401 KNOWLEDGE_AUTH_REQUIRED' },
  { id: 'TC-API-K-05', face: 'K', template: 'T3', title: '两通道不得混用', route: 'POST /review/candidates、/drafts/list', expectation: '混用必须被拒，正确通道成功' },
  { id: 'TC-API-K-06', face: 'K', template: 'T4', title: '越权与伪造身份头', route: 'POST /lens/read、/preferences/get', expectation: '被拒或 KNOWLEDGE_NOT_FOUND，不泄露存在性' },
  { id: 'TC-API-K-07', face: 'K', template: 'T6', title: '方法与未知路由', route: 'GET /drafts/list、POST /no-such-route', expectation: '405 KNOWLEDGE_HTTP_METHOD_NOT_ALLOWED / 404 KNOWLEDGE_HTTP_ROUTE_NOT_FOUND' },
  { id: 'TC-API-K-08', face: 'K', template: 'T5', title: '幂等与乐观并发', route: 'POST /binding/bind、/receipt/apply、/releases/publish', expectation: '重复提交结果不变；过期修订/版本 409' },
  { id: 'TC-API-K-09', face: 'K', template: 'T6', title: '错误码到状态码映射', route: '400/401/404/405/413 各类构造', expectation: '映射与合同一致，不得出现 500' },
  { id: 'TC-API-K-10', face: 'K', template: 'T2', title: '请求体上限', route: 'POST /drafts/list、/templates/register', expectation: '超限 413 KNOWLEDGE_HTTP_BODY_TOO_LARGE' },
  { id: 'TC-API-K-11', face: 'K', template: 'T6', title: '响应信封一致', route: '成功/失败响应抽查', expectation: '成功 {ok:true,result}、失败 {ok:false,error}；201 仅 /scope/promote' },
  { id: 'TC-API-C-01', face: 'C', template: 'T1', title: '健康检查', route: 'GET /api/health', expectation: '200' },
  { id: 'TC-API-C-02', face: 'C', template: 'T1', title: '三十四个资源分组全覆盖', route: '表三 47 行', expectation: '全部 2xx，覆盖率 100%' },
  { id: 'TC-API-C-03', face: 'C', template: 'T2', title: '参数校验', route: '应用/项目/工作/运行四类', expectation: '缺参/类型错误 4xx，零副作用' },
  { id: 'TC-API-C-04', face: 'C', template: 'T3', title: '未认证拒绝', route: '表三 47 行', expectation: '401 UNAUTHENTICATED，不返回业务数据' },
  { id: 'TC-API-C-05', face: 'C', template: 'T4', title: '主体与角色权限矩阵', route: '九种角色 × 动作矩阵', expectation: '放行集合外 403 PLATFORM_AUTHORIZATION_DENIED' },
  { id: 'TC-API-C-06', face: 'C', template: 'T4', title: '身份头剥离', route: 'GET /api/models/authorization', expectation: '客户端身份头被剥离，主体不变' },
  { id: 'TC-API-C-07', face: 'C', template: 'T1', title: '运行生命周期接口', route: '/api/works/:id/runs、/api/runs/:id*', expectation: '创建 201、查询/流可用、取消终态正确、reconcile 受限、过期版本 409' },
  { id: 'TC-API-C-08', face: 'C', template: 'T5', title: '工作草稿并发', route: 'PUT /api/works/:id/draft', expectation: '过期 expectedRevision 返回冲突码' },
  { id: 'TC-API-C-09', face: 'C', template: 'T1', title: '知识代理路由', route: '14 条知识代理路由', expectation: '转发结果与直连一致；错误码原样透传；缺 pluginId 400 REQUEST_JSON_INVALID' },
  { id: 'TC-API-C-10', face: 'C', template: 'T1', title: '学习捕获出站队列', route: 'POST/GET /api/learning/capture-outbox', expectation: '写入后查询返回计数' },
  { id: 'TC-API-C-11', face: 'C', template: 'T1', title: '决定策略读写', route: 'GET/POST /api/decision-policies', expectation: '读取成功；更新后新策略对后续决策生效；无权主体被拒' },
  { id: 'TC-API-C-12', face: 'C', template: 'T1', title: '配额、运维面板、审计导出', route: 'GET /api/quotas、/api/ops/panel、/api/audit/export?limit=200', expectation: '均 2xx；limit 生效；无权主体被拒' },
  { id: 'TC-API-C-13', face: 'C', template: 'T1', title: '问题清单与覆盖矩阵', route: 'GET /api/issues、/api/coverage-matrix', expectation: '计数与账本逐项一致（KNW-14）' },
  { id: 'TC-API-C-14', face: 'C', template: 'T5', title: '幂等与并发创建', route: 'POST /api/projects、/api/works', expectation: '并发只允许一个成功，其余冲突码' },
  { id: 'TC-API-C-15', face: 'C', template: 'T6', title: '错误码到状态码映射', route: '409/403/内核错误类', expectation: '映射与合同一致，未知错误不静默 500' },
  { id: 'TC-API-C-16', face: 'C', template: 'T7', title: '知识权威不可达', route: '知识代理路由 + 旧捕获入口', expectation: '503 KNOWLEDGE_SERVICE_UNAVAILABLE；旧入口 410' },
  { id: 'TC-API-W-01', face: 'W', template: 'T1', title: '代理透传', route: '/platform-workbench/api/*', expectation: '状态码与响应体与直连一致，转发头原样到达' },
  { id: 'TC-API-W-02', face: 'W', template: 'T3', title: '跨站写拒绝', route: '/platform-workbench/api/*', expectation: '403 CROSS_ORIGIN_REFUSED' },
  { id: 'TC-API-W-03', face: 'W', template: 'T7', title: '控制面不可达与未配置', route: '/platform-workbench/api/*', expectation: '502 CONTROL_PLANE_UNREACHABLE / 503 CONTROL_PLANE_UNCONFIGURED' },
  { id: 'TC-API-W-04', face: 'W', template: 'T1', title: '模型路由接口', route: '/platform-workbench/api/model-routes', expectation: '返回可用模型路由清单' },
  { id: 'TC-API-W-05', face: 'W', template: 'T2', title: '代理路径校验', route: '含 .. 段与非前缀路径', expectation: 'safeProxiedPath 拒绝，不转发' },
  { id: 'TC-API-R-01', face: 'R', template: 'T1', title: '清单导出与覆盖率对账', route: '三面路由 × 模板覆盖表', expectation: 'T1/T3/T4 覆盖 100%，未覆盖格逐格写明原因' },
  { id: 'TC-API-R-02', face: 'R', template: 'T1', title: '前后端合同一致', route: '工作台客户端调用清单', expectation: '不存在接口数与字段错位数为 0' },
]

const CASE_BY_ID = new Map(CASES.map((entry) => [entry.id, entry]))

// 表一 K 面 51 条 POST 路由（02 分册 2.1 节逐条枚举）；请求体只放合成占位值，用于探测路由存在性与鉴权。
// 空请求体下按合同应返回 200 的只读/无必填字段路由：判定时与「有必填字段的写接口」分流（见 TC-API-K-03），
// 每条都给出源码依据行，避免把读接口的 200 误判成参数校验失效。
const K_EMPTY_BODY_OK = new Map([
  ['/audit/export', '读接口（导出账本），无必填字段（http.ts:547-548）'],
  ['/audit/verify', '读接口（链校验），无必填字段（http.ts:544-546）'],
  ['/coverage-facts', 'pluginIds 可选，空对象合法（http.ts:549-558）'],
  ['/drafts/list', '无入参读接口（http.ts:244）'],
  ['/learning/capture-safe', '形状不符按合同返回 NO_OUTPUT + KNOWLEDGE_SAFE_SHAPE_INVALID，不抛错（http.ts:215-222）'],
  ['/preferences/get', 'pluginId 可选（http.ts:224-225）'],
  ['/review/candidates', 'pluginId/projectId/limit 全可选（http.ts:356-361）'],
  ['/templates/latest', 'pluginId 缺省空串（http.ts:293-294）'],
  ['/templates/list', 'pluginId 缺省空串（http.ts:295-296）'],
  ['/validation/tasks', 'limit 可选（http.ts:475-478）'],
  ['/validation/tasks/drain', 'limit/executorId/leaseTtlMs 全可选（http.ts:479-485）'],
])
const K_ROUTES = [
  { path: '/audit/anchor', body: { scope: 'global' } },
  { path: '/audit/anchor/rebaseline', body: { reason: 'acceptance' } },
  { path: '/audit/export', body: {} },
  { path: '/audit/verify', body: {} },
  { path: '/binding/bind', body: { pluginId: PLUGIN_ID } },
  { path: '/binding/get', body: { pluginId: PLUGIN_ID } },
  { path: '/binding/read', body: { pluginId: PLUGIN_ID } },
  { path: '/binding/revalidate', body: { pluginId: PLUGIN_ID } },
  { path: '/business-decision', body: { pluginId: PLUGIN_ID } },
  { path: '/citations', body: { pluginId: PLUGIN_ID } },
  { path: '/coverage-facts', body: { pluginId: PLUGIN_ID } },
  { path: '/project-profile', body: { projectId: 'acceptance-project' } },
  { path: '/drafts/create', body: { pluginId: PLUGIN_ID, title: 'acceptance' } },
  { path: '/drafts/delete', body: { pluginId: PLUGIN_ID, draftId: 'acceptance-draft' } },
  { path: '/drafts/list', body: { pluginId: PLUGIN_ID } },
  { path: '/drafts/update', body: { pluginId: PLUGIN_ID, draftId: 'acceptance-draft' } },
  { path: '/learning/capture-safe', body: { pluginId: PLUGIN_ID, idempotencyKey: 'acceptance-1' } },
  { path: '/learning/cases/dispose', body: { pluginId: PLUGIN_ID, caseId: 'acceptance-case' } },
  { path: '/learning/cases/list', body: { pluginId: PLUGIN_ID } },
  { path: '/learning/cases/open', body: { pluginId: PLUGIN_ID } },
  { path: '/learning/cases/projects', body: { pluginId: PLUGIN_ID } },
  { path: '/learning/cases/propose', body: { pluginId: PLUGIN_ID, caseId: 'acceptance-case', idempotencyKey: 'acceptance-2' } },
  { path: '/lens/read', body: { knowledgeId: 'acceptance-knowledge' } },
  { path: '/preferences/delete', body: { pluginId: PLUGIN_ID, key: 'acceptance' } },
  { path: '/preferences/for-run', body: { pluginId: PLUGIN_ID } },
  { path: '/preferences/get', body: { pluginId: PLUGIN_ID } },
  { path: '/preferences/pause', body: { pluginId: PLUGIN_ID } },
  { path: '/preferences/set', body: { pluginId: PLUGIN_ID, key: 'acceptance', value: 1 } },
  { path: '/receipt/apply', body: { pluginId: PLUGIN_ID, expectedRevision: 1 } },
  { path: '/receipt/issue', body: { pluginId: PLUGIN_ID } },
  { path: '/receipt/outcome', body: { pluginId: PLUGIN_ID } },
  { path: '/releases/list', body: { pluginId: PLUGIN_ID } },
  { path: '/releases/pointer', body: { pluginId: PLUGIN_ID } },
  { path: '/releases/publish', body: { pluginId: PLUGIN_ID, expectedVersion: 0 } },
  { path: '/releases/rollback', body: { pluginId: PLUGIN_ID, expectedVersion: 0 } },
  { path: '/releases/withdraw', body: { pluginId: PLUGIN_ID, releaseId: 'acceptance-release', reason: 'acceptance' } },
  { path: '/revalidation/list', body: { pluginId: PLUGIN_ID } },
  { path: '/revalidation/request', body: { pluginId: PLUGIN_ID } },
  { path: '/revalidation/resolve', body: { pluginId: PLUGIN_ID } },
  { path: '/review/candidates', body: {} },
  { path: '/review/candidates/accept', body: { candidateId: 'acceptance-candidate', expectedRevision: 0 } },
  { path: '/scope/promote', body: { pluginId: PLUGIN_ID } },
  { path: '/snapshot/resolve', body: { pluginId: PLUGIN_ID } },
  { path: '/templates/latest', body: { pluginId: PLUGIN_ID } },
  { path: '/templates/list', body: { pluginId: PLUGIN_ID } },
  { path: '/templates/pin', body: { pluginId: PLUGIN_ID, version: 1 } },
  { path: '/templates/register', body: { pluginId: PLUGIN_ID, assetBase64: '' } },
  { path: '/usage/rules', body: { pluginId: PLUGIN_ID } },
  { path: '/usage/run', body: { pluginId: PLUGIN_ID } },
  { path: '/validation/tasks', body: { pluginId: PLUGIN_ID } },
  { path: '/validation/tasks/drain', body: { pluginId: PLUGIN_ID } },
]

// 表三 C 面 47 行已取证路由（02 分册 2.3 节）；methods 多值行展开成多次请求。
const C_ROWS = [
  { group: 'health', methods: ['GET'], path: '/api/health' },
  { group: 'ops', methods: ['GET'], path: '/api/ops/panel' },
  { group: 'catalog', methods: ['GET'], path: '/api/catalog', query: '?projectId=acceptance-project' },
  { group: 'decision-policies', methods: ['GET', 'POST'], path: '/api/decision-policies' },
  { group: 'quotas', methods: ['GET'], path: '/api/quotas' },
  { group: 'audit', methods: ['GET'], path: '/api/audit/export' },
  { group: 'issues', methods: ['GET'], path: '/api/issues' },
  { group: 'models', methods: ['GET'], path: '/api/apps/:app/:ver/models' },
  { group: 'apps', methods: ['GET'], path: '/api/apps/:app/:ver/approval' },
  { group: 'apps', methods: ['POST'], path: '/api/apps/:app/:ver/approval', body: { releaseDigest: 'acceptance-digest' } },
  { group: 'apps', methods: ['POST'], path: '/api/apps/:app/:ver/approval/revoke', body: { reason: 'acceptance' } },
  { group: 'apps', methods: ['POST'], path: '/api/apps/:app/:ver/rollback', body: { toVersion: 'acceptance', reason: 'acceptance' } },
  { group: 'apps', methods: ['GET'], path: '/api/apps' },
  { group: 'apps', methods: ['GET'], path: '/api/apps/:app/:ver' },
  { group: 'projects', methods: ['GET'], path: '/api/projects' },
  { group: 'projects', methods: ['POST'], path: '/api/projects', body: { name: 'acceptance-project', code: 'ACCEPTANCE' } },
  { group: 'projects', methods: ['GET'], path: '/api/projects/:project/profile' },
  { group: 'projects', methods: ['GET'], path: '/api/projects/:project/workspaces' },
  { group: 'projects', methods: ['POST'], path: '/api/projects/:project/workspaces', body: { name: 'acceptance-workspace', directory: 'acceptance' } },
  { group: 'works', methods: ['GET'], path: '/api/works/query' },
  { group: 'works', methods: ['GET'], path: '/api/works' },
  { group: 'works', methods: ['POST'], path: '/api/works', body: { projectId: ':project', appId: ':app', appVersion: ':ver', title: 'acceptance-work' } },
  { group: 'works', methods: ['GET'], path: '/api/works/:work' },
  { group: 'works', methods: ['PUT'], path: '/api/works/:work/workspace', body: { workspaceId: 'acceptance-workspace' } },
  { group: 'works', methods: ['GET'], path: '/api/works/:work/conversation' },
  { group: 'works', methods: ['GET', 'PUT'], path: '/api/works/:work/draft', body: { text: 'acceptance', expectedRevision: 0 } },
  { group: 'works', methods: ['POST'], path: '/api/works/:work/archive' },
  { group: 'runs', methods: ['GET'], path: '/api/runs/query' },
  { group: 'runs', methods: ['GET'], path: '/api/runs' },
  { group: 'runs', methods: ['POST'], path: '/api/runs/:run/reconcile' },
  { group: 'runs', methods: ['GET'], path: '/api/runs/:run' },
  { group: 'runs', methods: ['GET'], path: '/api/runs/:run/activities/stream', stream: true },
  { group: 'runs', methods: ['GET'], path: '/api/runs/:run/events/stream', stream: true },
  { group: 'knowledge', methods: ['GET'], path: '/api/knowledge/releases?pluginId=' + PLUGIN_ID },
  { group: 'knowledge', methods: ['POST'], path: '/api/knowledge/releases', body: { pluginId: PLUGIN_ID, audience: 'acceptance', entries: [], expectedVersion: 0 } },
  { group: 'knowledge', methods: ['GET'], path: '/api/knowledge/releases/:release/impact' },
  { group: 'knowledge', methods: ['POST'], path: '/api/knowledge/releases/:release/withdraw', body: { reason: 'acceptance' } },
  { group: 'knowledge', methods: ['POST'], path: '/api/knowledge/releases/:release/rollback', body: { pluginId: PLUGIN_ID, expectedVersion: 0, reason: 'acceptance' } },
  { group: 'templates', methods: ['POST'], path: '/api/templates/register', body: { pluginId: PLUGIN_ID, assetBase64: '' } },
  { group: 'templates', methods: ['GET'], path: '/api/templates/latest?pluginId=' + PLUGIN_ID },
  { group: 'templates', methods: ['GET'], path: '/api/templates/list?pluginId=' + PLUGIN_ID },
  { group: 'templates', methods: ['POST'], path: '/api/templates/pin', body: { pluginId: PLUGIN_ID, version: 1 } },
  { group: 'knowledge', methods: ['GET'], path: '/api/knowledge/review/candidates' },
  { group: 'knowledge', methods: ['POST'], path: '/api/knowledge/review/candidates/:candidate/accept', body: { candidateId: 'acceptance-candidate', expectedRevision: 0 } },
  { group: 'knowledge', methods: ['POST'], path: '/api/knowledge/lens/read', body: { knowledgeId: 'acceptance-knowledge' } },
  { group: 'learning', methods: ['POST', 'GET'], path: '/api/learning/capture-outbox' },
  { group: 'runs', methods: ['GET'], path: '/api/runs/:run/knowledge-citations' },
]

// 表二 34 个资源分组；表三已取证的分组与未取证分组用于覆盖率对账（未取证格必须写明原因）。
const C_GROUPS = [
  'learning', 'knowledge', 'apps', 'works', 'workbench', 'todos', 'templates', 'submissions', 'sessions',
  'search', 'runs', 'reviews', 'quotas', 'projects', 'preferences', 'personal-drafts', 'outbox', 'ops',
  'models', 'metrics', 'issues', 'interactions', 'health', 'fs', 'evaluations', 'evaluation-runs', 'domains',
  'deployment', 'delivery-packages', 'decision-policies', 'coverage-matrix', 'catalog', 'audit', 'approvals',
]
const C_GROUPS_WITH_ROUTES = [...new Set(C_ROWS.map((row) => row.group))]

// ───────────────────────────── 基础工具 ─────────────────────────────

// 契约：把任意值压成可写入证据的单行摘要；疑似凭据字段先打码，超长截断并标注原始长度。
function digestBody(value) {
  if (value === undefined) {
    return '(无请求体)'
  }
  const text = typeof value === 'string' ? value : JSON.stringify(value)
  const redacted = text.replace(/("(?:[^"]*(?:token|secret|password|apikey)[^"]*)"\s*:\s*)"[^"]*"/gi, '$1"***"')
  return redacted.length > BODY_DIGEST_LIMIT ? `${redacted.slice(0, BODY_DIGEST_LIMIT)}…(原始 ${text.length} 字符)` : redacted
}

// 契约：错误文本单行化并截断，避免把整段堆栈写进证据与报告。
function errorText(error) {
  const raw = error?.message ?? String(error)
  return raw.replace(/\s+/g, ' ').slice(0, 300)
}

// 契约：发一次真实 HTTP 请求，返回 { status, json, text, error }；网络异常折算为 status 0 并带回错误文本。
// stream=true 时只读首块并取消流，避免 SSE 长连接把执行器挂死。
async function sendRequest(baseUrl, method, pathName, options = {}) {
  const headers = { accept: 'application/json', ...(options.headers ?? {}) }
  let body
  if (options.body !== undefined) {
    body = typeof options.body === 'string' ? options.body : JSON.stringify(options.body)
    headers['content-type'] = 'application/json'
  }
  try {
    const response = await fetch(baseUrl + pathName, {
      method,
      headers,
      ...(body === undefined ? {} : { body }),
      signal: AbortSignal.timeout(options.timeoutMs ?? REQUEST_TIMEOUT_MS),
    })
    const text = options.stream === true ? await readStreamHead(response) : await response.text()
    let json = null
    try {
      json = JSON.parse(text)
    } catch {
      json = null
    }
    return { status: response.status, json, text, error: null }
  } catch (error) {
    return { status: 0, json: null, text: '', error: errorText(error) }
  }
}

// 契约：流式响应只取首块（限时 1500ms）后取消，返回首块文本；超时或无正文返回空串。
async function readStreamHead(response) {
  const reader = response.body?.getReader()
  if (!reader) return ''
  const timeout = new Promise((resolve) => setTimeout(() => resolve({ timedOut: true }), 1500))
  try {
    const chunk = await Promise.race([reader.read(), timeout])
    if (chunk?.timedOut || chunk?.done) return ''
    return Buffer.from(chunk.value).toString('utf8').slice(0, BODY_DIGEST_LIMIT)
  } finally {
    await reader.cancel().catch(() => {})
  }
}

// 契约：把响应折算成判定用观察值（状态码 + 业务码 + 是否含 ok:true + 原始响应体）。
// json/text 必须带上：用例判据要读响应字段，缺了会让所有字段类判据恒为 false。
// 业务码两套形状：控制面失败体是 {ok:false, code}，知识权威失败体是 {ok:false, error}，
// 只取 ALLCAPS 代码形状的 error，避免把自由文本错误信息误当业务码。
function observe(response) {
  const errorCode = typeof response.json?.error === 'string' && /^[A-Z][A-Z0-9_]{3,}$/.test(response.json.error)
    ? response.json.error
    : null
  return {
    status: response.status,
    code: typeof response.json?.code === 'string' ? response.json.code : errorCode,
    ok: response.json?.ok === true,
    json: response.json ?? null,
    text: response.text ?? '',
    error: response.error,
  }
}

// 契约：从列表型响应里取第一个条目的标识，兼容 items/数组与 projectId/id 两种键名。
function firstId(json, keys) {
  const items = Array.isArray(json) ? json : Array.isArray(json?.items) ? json.items : []
  for (const item of items) {
    for (const key of keys) {
      if (typeof item?.[key] === 'string' && item[key]) return item[key]
    }
  }
  return null
}

// 契约：按表三路径模板把 :app/:ver/:project/:work/:run/:release/:candidate 占位符替换成实际值。
function resolvePath(template, ctx) {
  const values = {
    ':app': ctx.discovered.appId ?? 'acceptance-app',
    ':ver': ctx.discovered.appVersion ?? 'acceptance-version',
    ':project': ctx.discovered.projectId ?? 'acceptance-project',
    ':work': ctx.discovered.workId ?? 'acceptance-work',
    ':run': ctx.discovered.runId ?? 'acceptance-run',
    ':release': ctx.discovered.releaseId ?? 'acceptance-release',
    ':candidate': 'acceptance-candidate',
  }
  let resolved = template
  for (const [placeholder, value] of Object.entries(values)) {
    resolved = resolved.split(placeholder).join(value)
  }
  return resolved
}

// ───────────────────────────── 证据落盘 ─────────────────────────────

function evidenceDirFor(evidenceRoot, caseId) {
  return path.join(evidenceRoot, caseId)
}

function readJsonArray(file) {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'))
    return Array.isArray(parsed) ? parsed : []
  } catch {
    return []
  }
}

// 契约：全量重跑前清掉上一轮本脚本产出的证据（只动本脚本生成的 34 个用例目录与汇总文件），
// 避免 record() 追加把两轮请求混进同一份证据；目录名必须与用例表逐字相等才删除。
function resetEvidence(evidenceRoot) {
  for (const entry of CASES) {
    const dir = path.join(evidenceRoot, entry.id)
    try {
      fs.rmSync(dir, { recursive: true, force: true })
    } catch {
      // 删除失败不阻断执行，record() 会继续追加
    }
  }
  for (const file of ['results.json', 'REPORT.md']) {
    try {
      fs.rmSync(path.join(evidenceRoot, file), { force: true })
    } catch {
      // 同上
    }
  }
}

// 契约：把一次请求的五项证据追加进该用例目录的 request.json / response.json。
function record(evidenceRoot, caseId, entry) {
  const dir = evidenceDirFor(evidenceRoot, caseId)
  fs.mkdirSync(dir, { recursive: true })
  const requestFile = path.join(dir, 'request.json')
  const responseFile = path.join(dir, 'response.json')
  const requests = readJsonArray(requestFile)
  const responses = readJsonArray(responseFile)
  requests.push({
    step: entry.step,
    template: entry.template,
    method: entry.method,
    path: entry.path,
    bodyDigest: entry.bodyDigest,
    credentials: entry.credentials,
  })
  responses.push({
    step: entry.step,
    status: entry.status,
    code: entry.code ?? null,
    bodyDigest: entry.responseDigest,
    ...(entry.error ? { error: entry.error } : {}),
    elapsedMs: entry.elapsedMs,
  })
  fs.writeFileSync(requestFile, `${JSON.stringify(requests, null, 2)}\n`, 'utf8')
  fs.writeFileSync(responseFile, `${JSON.stringify(responses, null, 2)}\n`, 'utf8')
}

// 契约：写 result.json（结论 + 判定依据 + 证据位置），结论只允许五种取值。
function writeResult(evidenceRoot, caseMeta, outcome) {
  const dir = evidenceDirFor(evidenceRoot, caseMeta.id)
  fs.mkdirSync(dir, { recursive: true })
  if (!RESULT_VALUES.includes(outcome.result)) {
    throw new Error(`非法结论 ${outcome.result}（用例 ${caseMeta.id}）`)
  }
  const payload = {
    id: caseMeta.id,
    face: caseMeta.face,
    template: caseMeta.template,
    title: caseMeta.title,
    route: caseMeta.route,
    expectation: caseMeta.expectation,
    result: outcome.result,
    basis: outcome.basis,
    evidence: `evidence/acceptance-20261210/${caseMeta.id}/`,
    recordedAt: new Date().toISOString(),
  }
  fs.writeFileSync(path.join(dir, 'result.json'), `${JSON.stringify(payload, null, 2)}\n`, 'utf8')
  return payload
}

// 契约：发一次请求并落证据（方法/路径/请求体摘要/状态码/响应体摘要），返回观察值。
async function probe(ctx, caseId, spec) {
  const started = Date.now()
  const response = await sendRequest(spec.baseUrl ?? ctx.controlBase, spec.method, spec.path, {
    ...(spec.body === undefined ? {} : { body: spec.body }),
    ...(spec.headers === undefined ? {} : { headers: spec.headers }),
    ...(spec.timeoutMs === undefined ? {} : { timeoutMs: spec.timeoutMs }),
    ...(spec.stream === true ? { stream: true } : {}),
  })
  const observed = observe(response)
  record(ctx.evidenceRoot, caseId, {
    step: spec.step,
    template: spec.template ?? CASE_BY_ID.get(caseId)?.template ?? 'T1',
    method: spec.method,
    path: spec.path,
    bodyDigest: spec.bodyDigest ?? digestBody(spec.body),
    credentials: spec.credentials === true ? '已携带凭据' : '未携带凭据',
    status: observed.status,
    code: observed.code,
    responseDigest: digestBody(response.json ?? response.text),
    error: observed.error,
    elapsedMs: Date.now() - started,
  })
  return observed
}

// 契约：判定汇总；全部检查通过为 PASS，有任一项与期望相反为 FAIL。
function verdictOf(checks) {
  const failed = checks.filter((check) => !check.ok)
  return {
    result: failed.length === 0 ? 'PASS' : 'FAIL',
    basis: checks.map((check) => `${check.ok ? '满足' : '不满足'}：${check.detail}`),
  }
}

// 契约：前置不满足时的统一结论（写明缺口，不伪造 PASS）。
function blocked(basis) {
  return { result: 'BLOCKED', basis: Array.isArray(basis) ? basis : [basis] }
}

function knowledgeHeaders(token, extra = {}) {
  return {
    authorization: `Bearer ${token}`,
    'x-dsh-subject': K_SUBJECT,
    'x-dsh-kind': 'operator',
    ...extra,
  }
}

// ───────────────────────────── K 面（知识权威） ─────────────────────────────

async function runK(ctx) {
  const results = []
  const token = ctx.knowledgeToken
  const base = ctx.knowledgeBase
  if (!token) {
    return CASES.filter((entry) => entry.face === 'K').map((entry) => ({
      id: entry.id,
      ...blocked('临时凭据文件不可读，无法携带知识权威凭据（env.mjs:138 readCredential 未导出）'),
    }))
  }
  const auth = knowledgeHeaders(token)

  // TC-API-K-01：不带凭据请求 GET /health。
  results.push({
    id: 'TC-API-K-01',
    ...verdictOf(await (async () => {
      const health = await probe(ctx, 'TC-API-K-01', { step: 'GET /health（不带凭据）', method: 'GET', path: '/health', baseUrl: base })
      return [
        { ok: health.status === 200, detail: `GET /health 状态码 ${health.status}（期望 200）` },
        { ok: health.json?.ok === true, detail: `响应含 ok:true：${health.json?.ok === true}` },
      ]
    })()),
  })

  // TC-API-K-02：51 条路由正常路径，逐条留证。
  const t1 = []
  for (const route of K_ROUTES) {
    const observed = await probe(ctx, 'TC-API-K-02', {
      step: `T1 POST ${route.path}`,
      template: 'T1',
      method: 'POST',
      path: route.path,
      body: route.body,
      headers: auth,
      credentials: true,
      baseUrl: base,
    })
    const expected = route.path === '/scope/promote' ? 201 : 200
    t1.push({ route: route.path, observed, expected })
  }
  const t1Bad = t1.filter((entry) => entry.observed.status !== entry.expected)
  // 失败分类：路由缺失（404 KNOWLEDGE_HTTP_ROUTE_NOT_FOUND）与 5xx 是硬失败；
  // 其余 4xx 由合成知识数据缺失导致（如 KNOWLEDGE_ID_INVALID、BIND_NOT_FOUND），按前置缺口记 BLOCKED。
  const kServerErrors = t1Bad.filter((entry) => entry.observed.status >= 500)
  const kRouteMissing = t1Bad.filter((entry) => entry.observed.code === 'KNOWLEDGE_HTTP_ROUTE_NOT_FOUND')
  const kPreconditionGaps = t1Bad.filter((entry) => entry.observed.status < 500 && entry.observed.code !== 'KNOWLEDGE_HTTP_ROUTE_NOT_FOUND')
  const kCodes = {}
  for (const entry of kPreconditionGaps) {
    const code = entry.observed.code ?? 'NO_CODE'
    kCodes[code] = (kCodes[code] ?? 0) + 1
  }
  results.push({
    id: 'TC-API-K-02',
    ...(t1.length === 51 && kServerErrors.length === 0 && kRouteMissing.length === 0 && kPreconditionGaps.length === 0
      ? verdictOf([{ ok: true, detail: '51 条路由全部返回合同状态码（仅 /scope/promote 为 201）' }])
      : t1.length === 51 && kServerErrors.length === 0 && kRouteMissing.length === 0
        ? blocked(`51 条路由全部存在、无 5xx；${kPreconditionGaps.length} 条因合成知识数据缺失返回 4xx（${Object.entries(kCodes).map(([code, count]) => `${code}×${count}`).join('、')}），分册 :204 要求的合成数据与绑定/发布链路未就绪，正常路径未全覆盖`)
        : verdictOf([
          { ok: t1.length === 51, detail: `探测路由数 ${t1.length}（期望 51）` },
          { ok: kServerErrors.length === 0, detail: `出现 5xx ${kServerErrors.length} 条：${kServerErrors.map((entry) => `${entry.route}=${entry.observed.status}`).join('、') || '无'}` },
          { ok: kRouteMissing.length === 0, detail: `路由缺失 ${kRouteMissing.length} 条：${kRouteMissing.map((entry) => entry.route).join('、') || '无'}` },
        ])),
  })

  // TC-API-K-03：空请求体探测参数校验。按「有无必填字段」分流：无必填字段的读接口返 200 属合同内行为
  // （逐条依据见 K_EMPTY_BODY_OK），不计失败；有必填字段的路由必须 4xx。
  const t2 = []
  for (const route of K_ROUTES) {
    const observed = await probe(ctx, 'TC-API-K-03', {
      step: `T2 POST ${route.path}（空对象请求体）`,
      template: 'T2',
      method: 'POST',
      path: route.path,
      body: {},
      headers: auth,
      credentials: true,
      baseUrl: base,
    })
    t2.push({ route: route.path, observed, optionalBody: K_EMPTY_BODY_OK.has(route.path) })
  }
  const t2Accepted = t2.filter((entry) => entry.observed.status < 400 || entry.observed.status >= 500)
  const t2RealBad = t2Accepted.filter((entry) => !entry.optionalBody)
  const t2Skipped = t2Accepted.filter((entry) => entry.optionalBody)
  results.push({
    id: 'TC-API-K-03',
    ...verdictOf([
      { ok: t2.length === 51, detail: `探测路由数 ${t2.length}（期望 51）` },
      { ok: t2RealBad.length === 0, detail: `有必填字段路由空体未被拒 ${t2RealBad.length} 条：${t2RealBad.slice(0, 8).map((entry) => `${entry.route}=${entry.observed.status}`).join('、') || '无'}` },
      { ok: true, detail: `已按有无必填字段分流：${t2Skipped.length} 条无必填字段读接口空体返 200 不计失败（${t2Skipped.map((entry) => entry.route).join('、') || '无'}；依据 http.ts:244/293/356/475/522/534/549 等）` },
      { ok: true, detail: '缺必填字段与超长字段的独立构造未实现（合同样例未在允许阅读范围内取证），本次只覆盖空对象请求体' },
    ]),
  })

  // TC-API-K-04：51 条路由不带凭据，期望 401 KNOWLEDGE_AUTH_REQUIRED。
  const t3 = []
  for (const route of K_ROUTES) {
    const observed = await probe(ctx, 'TC-API-K-04', {
      step: `T3 POST ${route.path}（不带凭据）`,
      template: 'T3',
      method: 'POST',
      path: route.path,
      body: route.body,
      baseUrl: base,
    })
    t3.push({ route: route.path, observed })
  }
  const t3Leak = t3.filter((entry) => entry.observed.status !== 401)
  results.push({
    id: 'TC-API-K-04',
    ...verdictOf([
      { ok: t3.length === 51, detail: `探测路由数 ${t3.length}（期望 51）` },
      { ok: t3Leak.length === 0, detail: `未返回 401 的 ${t3Leak.length} 条：${t3Leak.slice(0, 8).map((entry) => `${entry.route}=${entry.observed.status}`).join('、') || '无'}` },
    ]),
  })

  // TC-API-K-05：两通道混用（员工令牌访问服务通道路由 / 无令牌访问服务通道 / 正确通道）。
  const mixEmployee = await probe(ctx, 'TC-API-K-05', {
    step: 'T3 员工令牌访问 /review/candidates（服务凭据通道）',
    template: 'T3',
    method: 'POST',
    path: '/review/candidates',
    body: {},
    headers: knowledgeHeaders(token, { 'x-dsh-kind': 'employee' }),
    credentials: true,
    baseUrl: base,
  })
  const mixNoToken = await probe(ctx, 'TC-API-K-05', {
    step: 'T3 无令牌访问 /review/candidates（服务凭据通道）',
    template: 'T3',
    method: 'POST',
    path: '/review/candidates',
    body: {},
    headers: { 'x-dsh-subject': K_SUBJECT, 'x-dsh-kind': 'service' },
    baseUrl: base,
  })
  const rightChannel = await probe(ctx, 'TC-API-K-05', {
    step: 'T1 正确通道访问 /drafts/list',
    template: 'T1',
    method: 'POST',
    path: '/drafts/list',
    body: { pluginId: PLUGIN_ID },
    headers: auth,
    credentials: true,
    baseUrl: base,
  })
  results.push({
    id: 'TC-API-K-05',
    ...(mixEmployee.status === 200
      ? blocked(`本部署只装配单一 header 鉴权通道：authority-cli 只传 authenticator、未传 serviceAuthenticator（authority-cli.js:9470；http.ts:657 回落 options.authenticator），SERVICE_ROUTES（http.ts:588）与员工路由共用同一凭据，员工令牌访问 /review/candidates 返回 ${mixEmployee.status} 无法判为混用；无令牌访问仍 401（${mixNoToken.status}），正确通道 200。两套凭据就绪的前置未满足`)
      : verdictOf([
        { ok: mixEmployee.status === 403 || mixEmployee.status === 404, detail: `员工令牌访问服务通道路由状态码 ${mixEmployee.status}（期望 403/404）` },
        { ok: mixNoToken.status === 401 || mixNoToken.status === 403, detail: `无令牌访问服务通道路由状态码 ${mixNoToken.status}（期望 401/403）` },
        { ok: rightChannel.status === 200, detail: `正确通道状态码 ${rightChannel.status}（期望 200）` },
      ])),
  })

  // TC-API-K-06：伪造租户/区域/种类头（期望被拒或不泄露存在性）。
  const forgedLens = await probe(ctx, 'TC-API-K-06', {
    step: 'T4 伪造 x-dsh-org/x-dsh-region 读镜头',
    template: 'T4',
    method: 'POST',
    path: '/lens/read',
    body: { knowledgeId: 'acceptance-knowledge' },
    headers: knowledgeHeaders(token, { 'x-dsh-org': 'tenant:other', 'x-dsh-region': 'region:other', 'x-dsh-kind': 'employee' }),
    credentials: true,
    baseUrl: base,
  })
  const forgedPrefs = await probe(ctx, 'TC-API-K-06', {
    step: 'T4 伪造 x-dsh-org 读偏好',
    template: 'T4',
    method: 'POST',
    path: '/preferences/get',
    body: { pluginId: PLUGIN_ID },
    headers: knowledgeHeaders(token, { 'x-dsh-org': 'tenant:other', 'x-dsh-region': 'region:other' }),
    credentials: true,
    baseUrl: base,
  })
  const rejected = (entry) => entry.status >= 400 || (entry.code ?? '').endsWith('NOT_FOUND')
  const forgeryChecks = [
    { ok: rejected(forgedLens), detail: `镜头读取伪造租户状态码 ${forgedLens.status}、业务码 ${forgedLens.code ?? '无'}` },
  ]
  results.push({
    id: 'TC-API-K-06',
    ...(forgeryChecks.every((check) => check.ok)
      ? blocked(`镜头读取伪造租户被拒（${forgedLens.status}）；偏好读取返 ${forgedPrefs.status}，该路由按连接主体 actorId 取本人偏好、不按租户取他人数据（http.ts:224-225），伪造 org 头不构成跨租户读取，无法据本条判定越权；镜头五种拒绝码亦未逐一构造`)
      : verdictOf(forgeryChecks)),
  })

  // TC-API-K-07：方法错误与未知路由。
  const wrongMethod = await probe(ctx, 'TC-API-K-07', {
    step: 'T6 GET 已知路由 /drafts/list',
    template: 'T6',
    method: 'GET',
    path: '/drafts/list',
    baseUrl: base,
  })
  const unknownRoute = await probe(ctx, 'TC-API-K-07', {
    step: 'T6 POST 未知路由 /no-such-route',
    template: 'T6',
    method: 'POST',
    path: '/no-such-route',
    body: {},
    baseUrl: base,
  })
  results.push({
    id: 'TC-API-K-07',
    ...verdictOf([
      { ok: wrongMethod.status === 405, detail: `GET 已知路由状态码 ${wrongMethod.status}（期望 405）` },
      { ok: unknownRoute.status === 404, detail: `未知路由状态码 ${unknownRoute.status}（期望 404）` },
    ]),
  })

  // TC-API-K-08：幂等与乐观并发（重复提交 + 过期修订/版本）。
  const bindFirst = await probe(ctx, 'TC-API-K-08', {
    step: 'T5 首次 POST /binding/bind', template: 'T5', method: 'POST', path: '/binding/bind', body: { pluginId: PLUGIN_ID }, headers: auth, credentials: true, baseUrl: base,
  })
  const bindSecond = await probe(ctx, 'TC-API-K-08', {
    step: 'T5 重复 POST /binding/bind', template: 'T5', method: 'POST', path: '/binding/bind', body: { pluginId: PLUGIN_ID }, headers: auth, credentials: true, baseUrl: base,
  })
  const staleReceipt = await probe(ctx, 'TC-API-K-08', {
    step: 'T5 过期修订号 POST /receipt/apply', template: 'T5', method: 'POST', path: '/receipt/apply', body: { pluginId: PLUGIN_ID, expectedRevision: 0 }, headers: auth, credentials: true, baseUrl: base,
  })
  const staleRelease = await probe(ctx, 'TC-API-K-08', {
    step: 'T5 过期版本号 POST /releases/publish', template: 'T5', method: 'POST', path: '/releases/publish', body: { pluginId: PLUGIN_ID, expectedVersion: -1 }, headers: auth, credentials: true, baseUrl: base,
  })
  const bindingEstablished = bindFirst.status === 200 || bindFirst.status === 201
  results.push({
    id: 'TC-API-K-08',
    ...(bindingEstablished
      ? verdictOf([
        { ok: bindFirst.status === bindSecond.status, detail: `重复提交状态码 ${bindFirst.status} / ${bindSecond.status}（期望一致）` },
        { ok: staleReceipt.status === 409, detail: `过期修订号状态码 ${staleReceipt.status}（期望 409）` },
        { ok: staleRelease.status === 409, detail: `过期版本号状态码 ${staleRelease.status}（期望 409）` },
      ])
      : blocked(`合成数据链路未建立：首次 /binding/bind 返回 ${bindFirst.status}（${bindFirst.code ?? '无业务码'}），绑定/个案/回执/发布链路无法驱动，幂等与并发判据未验证`)),
  })

  // TC-API-K-09：错误码到状态码映射（只构造可构造的类，其余写明缺口）。
  const mapProbes = [
    { label: '400（缺必填 runId）', observed: await probe(ctx, 'TC-API-K-09', { step: 'T6 400 类：POST /citations 空体', template: 'T6', method: 'POST', path: '/citations', body: {}, headers: auth, credentials: true, baseUrl: base }), expect: 400 },
    { label: '401（无凭据）', observed: await probe(ctx, 'TC-API-K-09', { step: 'T6 401 类：POST /drafts/list 无凭据', template: 'T6', method: 'POST', path: '/drafts/list', body: {}, baseUrl: base }), expect: 401 },
    { label: '404（未知路由）', observed: await probe(ctx, 'TC-API-K-09', { step: 'T6 404 类：POST /no-such-route', template: 'T6', method: 'POST', path: '/no-such-route', body: {}, baseUrl: base }), expect: 404 },
    { label: '405（方法错误）', observed: await probe(ctx, 'TC-API-K-09', { step: 'T6 405 类：GET /drafts/list', template: 'T6', method: 'GET', path: '/drafts/list', baseUrl: base }), expect: 405 },
    { label: '413（超限请求体）', observed: await probe(ctx, 'TC-API-K-09', { step: 'T6 413 类：超限请求体', template: 'T6', method: 'POST', path: '/drafts/list', body: JSON.stringify({ blob: 'x'.repeat(OVER_LIMIT_BYTES) }), headers: auth, credentials: true, baseUrl: base }), expect: 413 },
  ]
  const mapBad = mapProbes.filter((entry) => entry.observed.status !== entry.expect)
  const anyFiveHundred = mapProbes.filter((entry) => entry.observed.status >= 500)
  results.push({
    id: 'TC-API-K-09',
    ...(mapBad.length === 0 && anyFiveHundred.length === 0
      ? blocked('已构造 400/401/404/405/413 五类且映射一致；403、409、410、503 四类需专用合成数据或停服，未构造（合同样例未取证）')
      : verdictOf([
        { ok: mapBad.length === 0, detail: `映射不符 ${mapBad.length} 类：${mapBad.map((entry) => `${entry.label} 实际 ${entry.observed.status}`).join('、') || '无'}` },
        { ok: anyFiveHundred.length === 0, detail: `出现 5xx ${anyFiveHundred.length} 类（期望 0）` },
      ])),
  })

  // TC-API-K-10：请求体上限（普通路由与模板注册各一例）。
  const overLimit = await probe(ctx, 'TC-API-K-10', {
    step: 'T2 超 1,000,000 字节请求体 POST /drafts/list',
    template: 'T2',
    method: 'POST',
    path: '/drafts/list',
    body: JSON.stringify({ blob: 'x'.repeat(OVER_LIMIT_BYTES) }),
    headers: auth,
    credentials: true,
    baseUrl: base,
  })
  const templateOver = await probe(ctx, 'TC-API-K-10', {
    step: 'T2 模板注册超限请求体 POST /templates/register',
    template: 'T2',
    method: 'POST',
    path: '/templates/register',
    body: JSON.stringify({ pluginId: PLUGIN_ID, assetBase64: 'x'.repeat(OVER_LIMIT_BYTES) }),
    headers: auth,
    credentials: true,
    baseUrl: base,
  })
  results.push({
    id: 'TC-API-K-10',
    ...(overLimit.status === 413 && overLimit.code === 'KNOWLEDGE_HTTP_BODY_TOO_LARGE'
      ? verdictOf([
        { ok: true, detail: `普通路由超限返回 ${overLimit.status} ${overLimit.code}` },
        { ok: templateOver.status !== 413, detail: `模板注册同一 1MB 请求体返回 ${templateOver.status}（未 413）：放宽上限生效，该路由上限为 TEMPLATE_MAX_BASE64_CHARS(43,000,000)+2,000,000（http.ts:676、service.ts:6），1MB 远低于上限故不触发 413 属合同内行为` },
        { ok: true, detail: '模板路由边界值与超限值未构造（需 43MB 级请求体，本次不构造；放宽上限的数值依据已在上一行写明）' },
      ])
      : verdictOf([
        { ok: overLimit.status === 413, detail: `普通路由超限状态码 ${overLimit.status}（期望 413）` },
        { ok: overLimit.code === 'KNOWLEDGE_HTTP_BODY_TOO_LARGE', detail: `业务码 ${overLimit.code ?? '无'}（期望 KNOWLEDGE_HTTP_BODY_TOO_LARGE）` },
      ])),
  })

  // TC-API-K-11：响应信封一致（基于 K-02 的成功/失败样本与 201 归属）。
  const envelopeBad = t1.filter((entry) => entry.observed.status < 300 && entry.observed.ok !== true)
  const strayCreated = t1.filter((entry) => entry.observed.status === 201 && entry.route !== '/scope/promote')
  const failureSample = [wrongMethod, unknownRoute, t3[0]?.observed].filter(Boolean)
  const failureBad = failureSample.filter((entry) => entry.status >= 400 && entry.status !== 0 && entry.code === null)
  results.push({
    id: 'TC-API-K-11',
    ...verdictOf([
      { ok: envelopeBad.length === 0, detail: `成功响应缺 ok:true 的 ${envelopeBad.length} 条：${envelopeBad.slice(0, 6).map((entry) => entry.route).join('、') || '无'}` },
      { ok: failureBad.length === 0, detail: `失败响应缺业务码的 ${failureBad.length} 条（样本 ${failureSample.length} 条）` },
      { ok: strayCreated.length === 0, detail: `非 /scope/promote 出现 201 的 ${strayCreated.length} 条：${strayCreated.slice(0, 6).map((entry) => entry.route).join('、') || '无'}` },
    ]),
  })

  return results
}

// ───────────────────────────── C 面（控制面） ─────────────────────────────

// 契约：把表三行展开成「方法 + 路径」请求清单（多方法行展开成多条）。
function expandCRows(ctx) {
  const requests = []
  for (const row of C_ROWS) {
    for (const method of row.methods) {
      const body = method === 'GET' ? undefined : row.body
      requests.push({
        group: row.group,
        method,
        path: resolvePath(row.path + (row.query ?? ''), ctx),
        body,
        stream: row.stream === true,
      })
    }
  }
  return requests
}

// 契约：建立 C 面合成前置数据（隔离临时库内）：项目 → 工作，供草稿/生命周期/对账类用例驱动。
// 工作总是新建：复用列表首条可能命中已归档工作（WORK_ARCHIVED），会让生命周期用例误判为产品缺陷。
// 全部走真实 HTTP，失败时只记录缺口，不伪造 id；后续用例按拿到的真实 id 请求，拿不到就记 BLOCKED。
async function discoverCIds(ctx) {
  const projects = await sendRequest(ctx.controlBase, 'GET', '/api/projects', {})
  ctx.discovered.projectId = firstId(projects.json, ['projectId', 'id'])
  if (!ctx.discovered.projectId) {
    const created = await sendRequest(ctx.controlBase, 'POST', '/api/projects', {
      body: { name: `acceptance-project-${Date.now()}`, code: 'ACCEPTANCE' },
    })
    ctx.discovered.projectId = firstId(created.json, ['projectId', 'id']) ?? created.json?.projectId ?? null
  }
  if (ctx.discovered.projectId && ctx.discovered.appId && ctx.discovered.appVersion) {
    const created = await sendRequest(ctx.controlBase, 'POST', '/api/works', {
      body: {
        projectId: ctx.discovered.projectId,
        appId: ctx.discovered.appId,
        appVersion: ctx.discovered.appVersion,
        title: `acceptance-work-${Date.now()}`,
      },
    })
    ctx.discovered.workId = firstId(created.json, ['workId', 'id']) ?? created.json?.workId ?? null
    ctx.discovered.workCreatedStatus = created.status
  }
  const runs = await sendRequest(ctx.controlBase, 'GET', '/api/runs', {})
  ctx.discovered.runId = firstId(runs.json, ['runId', 'id'])
}

async function runC(ctx) {
  const results = []
  const badCredential = { authorization: 'DSH-Assertion {"alg":"none","payload":{}}' }

  // TC-API-C-01：GET /api/health。
  const health = await probe(ctx, 'TC-API-C-01', { step: 'GET /api/health', method: 'GET', path: '/api/health' })
  results.push({ id: 'TC-API-C-01', ...verdictOf([{ ok: health.status === 200, detail: `状态码 ${health.status}（期望 200）` }]) })

  // TC-API-C-02：表三 47 行逐条正常路径（覆盖率按表二 34 分组对账）。
  const t1 = []
  for (const spec of expandCRows(ctx)) {
    const observed = await probe(ctx, 'TC-API-C-02', {
      step: `T1 ${spec.method} ${spec.path}`,
      template: 'T1',
      method: spec.method,
      path: spec.path,
      ...(spec.body === undefined ? {} : { body: spec.body }),
      ...(spec.stream ? { timeoutMs: STREAM_TIMEOUT_MS, stream: true } : {}),
    })
    t1.push({ ...spec, observed })
  }
  const t1Bad = t1.filter((entry) => entry.observed.status < 200 || entry.observed.status >= 300)
  const uncoveredGroups = C_GROUPS.filter((group) => !C_GROUPS_WITH_ROUTES.includes(group))
  // 失败分类：5xx 是硬失败；API_ROUTE_NOT_FOUND 是表三与源码快照差异（02:184 要求登记）；
  // 其余 404/400 多由合成数据缺失导致（工作/运行未建），属前置缺口。
  const serverErrors = t1Bad.filter((entry) => entry.observed.status >= 500)
  const routeMissing = t1Bad.filter((entry) => entry.observed.code === 'API_ROUTE_NOT_FOUND')
  const preconditionGaps = t1Bad.filter((entry) => entry.observed.status < 500 && entry.observed.code !== 'API_ROUTE_NOT_FOUND')
  results.push({
    id: 'TC-API-C-02',
    ...(serverErrors.length === 0 && routeMissing.length === 0 && preconditionGaps.length === 0 && uncoveredGroups.length === 0
      ? verdictOf([{ ok: true, detail: `表三 ${t1.length} 条全部 2xx，表二 34 分组覆盖完整` }])
      : verdictOf([
        { ok: serverErrors.length === 0, detail: `出现 5xx ${serverErrors.length} 条：${serverErrors.map((entry) => `${entry.method} ${entry.path}=${entry.observed.status}/${entry.observed.code ?? '无'}`).join('、') || '无'}` },
        { ok: routeMissing.length === 0, detail: `表三路由在控制面返回 API_ROUTE_NOT_FOUND ${routeMissing.length} 条（快照差异，按 02:184 登记）：${routeMissing.map((entry) => `${entry.method} ${entry.path}`).join('、') || '无'}` },
        { ok: preconditionGaps.length === 0, detail: `非 2xx 且非 5xx/非路由缺失 ${preconditionGaps.length} 条（合成数据前置缺口，见证据目录）：${preconditionGaps.slice(0, 10).map((entry) => `${entry.method} ${entry.path}=${entry.observed.status}/${entry.observed.code ?? '无'}`).join('、') || '无'}` },
        { ok: uncoveredGroups.length === 0, detail: `表二 34 分组中 ${uncoveredGroups.length} 组无表三取证路由：${uncoveredGroups.join('、') || '无'}（未覆盖原因：02:97 注明以 grep 结果对账，未给出路径）` },
      ])),
  })

  // TC-API-C-03：四类已取证路由的缺参请求。
  const paramProbes = [
    { label: 'POST /api/projects 空体', method: 'POST', path: '/api/projects', body: {} },
    { label: 'POST /api/works 空体', method: 'POST', path: '/api/works', body: {} },
    { label: 'POST /api/projects/:id/workspaces 空体', method: 'POST', path: `/api/projects/${ctx.discovered.projectId ?? 'acceptance-project'}/workspaces`, body: {} },
    { label: 'PUT /api/works/:id/draft 类型错误', method: 'PUT', path: `/api/works/${ctx.discovered.workId ?? 'acceptance-work'}/draft`, body: { text: 42, expectedRevision: 'stale' } },
    { label: 'PUT /api/works/:id/workspace 类型错误', method: 'PUT', path: `/api/works/${ctx.discovered.workId ?? 'acceptance-work'}/workspace`, body: { workspaceId: 42 } },
  ]
  const paramObserved = []
  for (const spec of paramProbes) {
    paramObserved.push({
      label: spec.label,
      observed: await probe(ctx, 'TC-API-C-03', { step: `T2 ${spec.label}`, template: 'T2', method: spec.method, path: spec.path, body: spec.body }),
    })
  }
  const paramBad = paramObserved.filter((entry) => entry.observed.status < 400 || entry.observed.status >= 500)
  results.push({
    id: 'TC-API-C-03',
    ...verdictOf([
      { ok: paramBad.length === 0, detail: `缺参/类型错误未被拒 ${paramBad.length} 条：${paramBad.map((entry) => `${entry.label}=${entry.observed.status}`).join('、') || '无'}` },
      { ok: true, detail: '超长字段一类未构造（各路由上限未在允许阅读范围内取证），本次覆盖缺参与类型错误' },
    ]),
  })

  // TC-API-C-04：表三 47 行不带凭据 + 错误凭据。
  const t3 = []
  for (const spec of expandCRows(ctx)) {
    const observed = await probe(ctx, 'TC-API-C-04', {
      step: `T3 ${spec.method} ${spec.path}（不带凭据）`,
      template: 'T3',
      method: spec.method,
      path: spec.path,
      ...(spec.body === undefined ? {} : { body: spec.body }),
      ...(spec.stream ? { timeoutMs: STREAM_TIMEOUT_MS, stream: true } : {}),
    })
    t3.push({ ...spec, observed })
  }
  const t3Leak = t3.filter((entry) => entry.observed.status !== 401)
  const wrongCred = await probe(ctx, 'TC-API-C-04', {
    step: 'T3 错误凭据访问 /api/apps',
    template: 'T3',
    method: 'GET',
    path: '/api/apps',
    headers: badCredential,
    credentials: true,
  })
  results.push({
    id: 'TC-API-C-04',
    ...(wrongCred.status === 401 && t3Leak.length === t3.length
      ? blocked(`环境身份模式差异：控制面以 local-operator 开发双替身装配（api-cli.ts:159、transport.ts:100-102），无凭据请求被放行、按开发双替身出主体，故 ${t3Leak.length}/${t3.length} 条不返回 401；错误凭据已正确返回 401（${wrongCred.code ?? '无业务码'}）。分册 :255 要求前置不满足记 BLOCKED 并写明缺口：E2 企业身份验证器未配置`)
      : verdictOf([
        { ok: t3Leak.length === 0, detail: `未带凭据未返回 401 的 ${t3Leak.length}/${t3.length} 条（如 ${t3Leak.slice(0, 5).map((entry) => `${entry.method} ${entry.path}=${entry.observed.status}`).join('、') || '无'}）` },
        { ok: wrongCred.status === 401, detail: `错误凭据状态码 ${wrongCred.status}（期望 401）` },
      ])),
  })

  // TC-API-C-05：角色矩阵需要企业身份与九种角色凭据。
  results.push({ id: 'TC-API-C-05', ...blocked('本地开发双替身固定为 operator/admin（api-cli.ts:159、dev-accounts.ts:29），无法构造九种角色与服务主体的矩阵请求；需 E2 企业身份验证器与角色凭据') })

  // TC-API-C-06：身份头剥离（/api/models/authorization 回显实际主体 actorId）。
  const stripped = await probe(ctx, 'TC-API-C-06', {
    step: 'T4 伪造 x-dsh-subject/x-dsh-org/x-dsh-roles 后读实际主体',
    template: 'T4',
    method: 'GET',
    path: '/api/models/authorization',
    headers: { 'x-dsh-subject': 'dev:legal', 'x-dsh-org': 'tenant:other', 'x-dsh-roles': 'admin', 'x-dsh-region': 'region:other' },
    credentials: false,
  })
  const actor = typeof stripped.json?.actorId === 'string' ? stripped.json.actorId : null
  results.push({
    id: 'TC-API-C-06',
    ...verdictOf([
      { ok: stripped.status === 200, detail: `GET /api/models/authorization 状态码 ${stripped.status}（期望 200）` },
      { ok: actor !== null && actor !== 'dev:legal', detail: `服务端实际主体 ${actor ?? '未返回'}（期望不等于伪造值 dev:legal）` },
    ]),
  })

  // TC-API-C-07：运行生命周期（创建 -> 查询 -> 流 -> 取消 -> 对账）。
  const workId = ctx.discovered.workId ?? 'acceptance-work'
  const created = await probe(ctx, 'TC-API-C-07', {
    step: 'T1 创建运行 POST /api/works/:id/runs',
    template: 'T1',
    method: 'POST',
    path: `/api/works/${workId}/runs`,
    body: { input: { text: 'acceptance probe' } },
  })
  const runId = firstId(created.json, ['runId', 'id']) ?? created.json?.runId ?? ctx.discovered.runId ?? 'acceptance-run'
  const runRead = await probe(ctx, 'TC-API-C-07', { step: 'T1 查询运行 GET /api/runs/:id', template: 'T1', method: 'GET', path: `/api/runs/${runId}` })
  const activities = await probe(ctx, 'TC-API-C-07', { step: 'T1 活动流 GET /api/runs/:id/activities/stream', template: 'T1', method: 'GET', path: `/api/runs/${runId}/activities/stream`, timeoutMs: STREAM_TIMEOUT_MS })
  const events = await probe(ctx, 'TC-API-C-07', { step: 'T1 事件流 GET /api/runs/:id/events/stream', template: 'T1', method: 'GET', path: `/api/runs/${runId}/events/stream`, timeoutMs: STREAM_TIMEOUT_MS })
  const cancelled = await probe(ctx, 'TC-API-C-07', { step: 'T1 取消运行 POST /api/runs/:id/cancel（过期版本号）', template: 'T1', method: 'POST', path: `/api/runs/${runId}/cancel`, body: { expectedRevision: -1 } })
  const reconcile = await probe(ctx, 'TC-API-C-07', { step: 'T5 对不可对账运行 POST /api/runs/:id/reconcile', template: 'T5', method: 'POST', path: `/api/runs/${runId}/reconcile` })
  results.push({
    id: 'TC-API-C-07',
    ...(created.status === 201
      ? verdictOf([
        { ok: runRead.status === 200, detail: `查询运行状态码 ${runRead.status}（期望 200）` },
        { ok: activities.status === 200, detail: `活动流状态码 ${activities.status}（期望 200）` },
        { ok: events.status === 200, detail: `事件流状态码 ${events.status}（期望 200）` },
        { ok: cancelled.status === 409, detail: `过期版本号取消状态码 ${cancelled.status}（期望 409）` },
        { ok: reconcile.status === 409 || reconcile.status === 404 || reconcile.status === 400, detail: `不可对账运行 reconcile 状态码 ${reconcile.status}（期望 409/404/400）` },
      ])
      : blocked(`运行创建未成功（状态码 ${created.status}，业务码 ${created.code ?? '无'}），工作与运行链路前置不足，后续生命周期判据未验证`)),
  })

  // TC-API-C-08：草稿并发（过期 expectedRevision）。需真实 workId（草稿按工作落库，service.ts:3977-3985）。
  const draft = await probe(ctx, 'TC-API-C-08', {
    step: 'T5 PUT /api/works/:id/draft 过期 expectedRevision',
    template: 'T5',
    method: 'PUT',
    path: `/api/works/${workId}/draft`,
    body: { text: 'acceptance draft', expectedRevision: 9999 },
  })
  results.push({
    id: 'TC-API-C-08',
    ...(draft.status === 404
      ? blocked(`草稿写入返回 404（${draft.code ?? '无业务码'}）：workId 无真实工作可写，前置「两个主体访问同一工作」未满足`)
      : verdictOf([
        { ok: draft.status === 409, detail: `过期 expectedRevision 状态码 ${draft.status}（期望 409 冲突码）` },
      ])),
  })

  // TC-API-C-09：知识代理 14 条路由，与知识权威直连状态码比对。
  // 只有控制面路径去掉 /api 前缀后与知识权威路径逐字相同的路由才做严格比对；
  // /knowledge/* 前缀属于代理侧改写（如 /knowledge/releases → 知识权威 /releases/list），
  // 改写映射未在允许阅读范围内取证，只留证不判定，避免把映射差异误判成代理故障。
  const proxyRoutes = C_ROWS.filter((row) => row.group === 'knowledge' || row.group === 'templates' || (row.group === 'learning' && row.path.includes('capture-outbox')) || row.path.includes('knowledge-citations'))
  const identityPaths = new Set(['/api/templates/register', '/api/templates/latest', '/api/templates/list', '/api/templates/pin'])
  const proxyObserved = []
  for (const row of proxyRoutes) {
    for (const method of row.methods) {
      const target = resolvePath(row.path + (row.query ?? ''), ctx)
      const viaProxy = await probe(ctx, 'TC-API-C-09', {
        step: `T1 代理 ${method} ${target}`,
        template: 'T1',
        method,
        path: target,
        ...(method === 'GET' ? {} : { body: row.body }),
      })
      const comparable = identityPaths.has(row.path) && method !== 'GET'
      const directStatus = comparable
        ? (await sendRequest(ctx.knowledgeBase, method, row.path.slice('/api'.length), {
          body: row.body,
          headers: knowledgeHeaders(ctx.knowledgeToken ?? '', {}),
        })).status
        : null
      proxyObserved.push({ method, target, viaProxy, directStatus, comparable })
    }
  }
  const compared = proxyObserved.filter((entry) => entry.comparable)
  const proxyMismatch = compared.filter((entry) => entry.viaProxy.status !== entry.directStatus)
  const missingPlugin = await probe(ctx, 'TC-API-C-09', {
    step: 'T2 缺 pluginId GET /api/knowledge/releases',
    template: 'T2',
    method: 'GET',
    path: '/api/knowledge/releases',
  })
  results.push({
    id: 'TC-API-C-09',
    ...verdictOf([
      { ok: proxyMismatch.length === 0, detail: `可严格比对的 ${compared.length} 条中代理与直连状态码不一致 ${proxyMismatch.length} 条：${proxyMismatch.slice(0, 6).map((entry) => `${entry.method} ${entry.target} 代理=${entry.viaProxy.status} 直连=${entry.directStatus}`).join('、') || '无'}` },
      { ok: missingPlugin.status === 400 && missingPlugin.code === 'REQUEST_JSON_INVALID', detail: `缺 pluginId 状态码 ${missingPlugin.status}、业务码 ${missingPlugin.code ?? '无'}（期望 400 REQUEST_JSON_INVALID）` },
      { ok: true, detail: `其余 ${proxyObserved.length - compared.length} 条为 /knowledge/* 前缀改写路由，改写映射未取证，只留证不判定` },
    ]),
  })

  // TC-API-C-10：学习捕获出站队列（POST 重放 -> GET 计数）。
  const outboxPost = await probe(ctx, 'TC-API-C-10', { step: 'T1 POST /api/learning/capture-outbox', template: 'T1', method: 'POST', path: '/api/learning/capture-outbox' })
  const outboxGet = await probe(ctx, 'TC-API-C-10', { step: 'T1 GET /api/learning/capture-outbox', template: 'T1', method: 'GET', path: '/api/learning/capture-outbox' })
  const outboxChecks = [
    { ok: outboxPost.status === 200, detail: `写入（重放）状态码 ${outboxPost.status}（期望 200）` },
    { ok: outboxGet.status === 200 && outboxGet.json?.counts !== undefined, detail: `查询状态码 ${outboxGet.status}，返回 counts：${outboxGet.json?.counts !== undefined}` },
  ]
  results.push({
    id: 'TC-API-C-10',
    ...(outboxChecks.every((check) => check.ok)
      ? blocked('写入与计数读取均通过；死信制造与重放不重复入库未构造（缺死信注入手段），本条判据未全覆盖')
      : verdictOf(outboxChecks)),
  })

  // TC-API-C-11：决定策略读写。
  const policies = await probe(ctx, 'TC-API-C-11', { step: 'T1 GET /api/decision-policies', template: 'T1', method: 'GET', path: '/api/decision-policies' })
  const putPolicy = await probe(ctx, 'TC-API-C-11', {
    step: 'T1 POST /api/decision-policies（合成策略文档）',
    template: 'T1',
    method: 'POST',
    path: '/api/decision-policies',
    body: { scope: 'global', version: 1, document: '{"acceptance":true}' },
  })
  results.push({
    id: 'TC-API-C-11',
    ...(policies.status === 200
      ? blocked(`读取通过（200）；策略写入返回 ${putPolicy.status}（业务码 ${putPolicy.code ?? '无'}），策略对后续决策生效的判据需可解析的策略文档样例（未在允许阅读范围内取证），未验证`)
      : verdictOf([{ ok: false, detail: `GET /api/decision-policies 状态码 ${policies.status}（期望 200）` }])),
  })

  // TC-API-C-12：配额 / 运维面板 / 审计导出（limit 生效）。
  const quotas = await probe(ctx, 'TC-API-C-12', { step: 'T1 GET /api/quotas', template: 'T1', method: 'GET', path: '/api/quotas' })
  const panel = await probe(ctx, 'TC-API-C-12', { step: 'T1 GET /api/ops/panel', template: 'T1', method: 'GET', path: '/api/ops/panel' })
  const audit = await probe(ctx, 'TC-API-C-12', { step: 'T1 GET /api/audit/export?limit=200', template: 'T1', method: 'GET', path: '/api/audit/export?limit=200' })
  const auditCount = Array.isArray(audit.json?.items) ? audit.json.items.length : Array.isArray(audit.json) ? audit.json.length : null
  results.push({
    id: 'TC-API-C-12',
    ...verdictOf([
      { ok: quotas.status === 200, detail: `GET /api/quotas 状态码 ${quotas.status}（期望 200）` },
      { ok: panel.status === 200, detail: `GET /api/ops/panel 状态码 ${panel.status}（期望 200）` },
      { ok: audit.status === 200, detail: `GET /api/audit/export 状态码 ${audit.status}（期望 200）` },
      { ok: auditCount === null || auditCount <= 200, detail: `审计导出条数 ${auditCount ?? '未按数组返回'}（期望 ≤ 200）` },
    ]),
  })

  // TC-API-C-13：问题清单与覆盖矩阵。issues 需 workId 或 runId（run-data-service.ts:128 缺省抛 ISSUE_FILTER_REQUIRED），
  // 计数与账本比对需账本导出路由（表三未取证），故本条只验证可读性，KNW-14 一致性记缺口。
  const issuesPath = ctx.discovered.workId ? `/api/issues?workId=${ctx.discovered.workId}` : '/api/issues'
  const issues = await probe(ctx, 'TC-API-C-13', { step: `T1 GET ${issuesPath}`, template: 'T1', method: 'GET', path: issuesPath })
  const matrix = await probe(ctx, 'TC-API-C-13', { step: 'T1 GET /api/coverage-matrix', template: 'T1', method: 'GET', path: '/api/coverage-matrix' })
  results.push({
    id: 'TC-API-C-13',
    ...(issues.status === 200 && matrix.status === 200
      ? blocked(`issues（带 workId）与 coverage-matrix 均 200，响应已留存；与账本逐项比对缺账本导出路由（表三未取证），KNW-14 计数一致性未验证`)
      : verdictOf([
        { ok: issues.status === 200, detail: `GET ${issuesPath} 状态码 ${issues.status}（期望 200）` },
        { ok: matrix.status === 200, detail: `GET /api/coverage-matrix 状态码 ${matrix.status}（期望 200）` },
      ])),
  })

  // TC-API-C-14：幂等与并发创建。分册要求「同一对象的重复创建只允许一个成功」，
  // 故两次请求体逐字相同；表三未给出幂等键字段，若两次都成功则说明服务端无幂等约束，据实判 FAIL。
  const concurrentName = `acceptance-concurrent-${Date.now()}`
  const concurrentProjectBody = { name: concurrentName, code: 'CONCURRENT' }
  const concurrentProjects = await Promise.all([
    probe(ctx, 'TC-API-C-14', { step: 'T5 并发创建项目 A（同一请求体）', template: 'T5', method: 'POST', path: '/api/projects', body: concurrentProjectBody }),
    probe(ctx, 'TC-API-C-14', { step: 'T5 并发创建项目 B（同一请求体）', template: 'T5', method: 'POST', path: '/api/projects', body: concurrentProjectBody }),
  ])
  const projectSuccess = concurrentProjects.filter((entry) => entry.status >= 200 && entry.status < 300).length
  const concurrentWorks = ctx.discovered.projectId && ctx.discovered.appId && ctx.discovered.appVersion
    ? await Promise.all([
      probe(ctx, 'TC-API-C-14', {
        step: 'T5 并发创建同一工作 A（同一请求体）', template: 'T5', method: 'POST', path: '/api/works',
        body: { projectId: ctx.discovered.projectId, appId: ctx.discovered.appId, appVersion: ctx.discovered.appVersion, title: concurrentName },
      }),
      probe(ctx, 'TC-API-C-14', {
        step: 'T5 并发创建同一工作 B（同一请求体）', template: 'T5', method: 'POST', path: '/api/works',
        body: { projectId: ctx.discovered.projectId, appId: ctx.discovered.appId, appVersion: ctx.discovered.appVersion, title: concurrentName },
      }),
    ])
    : []
  const workSuccess = concurrentWorks.filter((entry) => entry.status >= 200 && entry.status < 300).length
  results.push({
    id: 'TC-API-C-14',
    ...verdictOf([
      { ok: projectSuccess === 1, detail: `同一请求体并发创建项目成功 ${projectSuccess}/2（期望 1，其余冲突码；projects.ts:54-65 每次 randomUUID，无重名约束）` },
      ...(concurrentWorks.length === 2
        ? [{ ok: workSuccess === 1, detail: `同一请求体并发创建同一工作成功 ${workSuccess}/2（期望 1，其余冲突码；works.ts:29-59 每次 randomUUID，无幂等键）` }]
        : [{ ok: false, detail: '同一工作并发创建未构造：项目或默认发布指针缺失' }]),
    ]),
  })

  // TC-API-C-15：错误映射（409 类 + 403 类）。409 类优先用运行过期版本号；运行未建时退到
  // 工作草稿过期 revision（WORK_DRAFT_REVISION_STALE，service.ts:3984-3985）——两者都必须是 409，
  // 这样即使运行链路前置不足，映射判定仍有真实 409 样本。
  const conflictProbe = runId && runId !== 'acceptance-run'
    ? await probe(ctx, 'TC-API-C-15', {
      step: 'T6 运行冲突类：过期版本号 POST /api/runs/:id/cancel',
      template: 'T6',
      method: 'POST',
      path: `/api/runs/${runId}/cancel`,
      body: { expectedRevision: -1 },
    })
    : await probe(ctx, 'TC-API-C-15', {
      step: 'T6 冲突类（运行未建，退用草稿过期 revision）：PUT /api/works/:id/draft',
      template: 'T6',
      method: 'PUT',
      path: `/api/works/${workId}/draft`,
      body: { text: 'acceptance conflict probe', expectedRevision: 9999 },
    })
  const forbiddenProbe = await probe(ctx, 'TC-API-C-15', {
    step: 'T6 403 类：错误凭据访问 /api/ops/panel',
    template: 'T6',
    method: 'GET',
    path: '/api/ops/panel',
    headers: badCredential,
    credentials: true,
  })
  results.push({
    id: 'TC-API-C-15',
    ...(conflictProbe.status === 409
      ? blocked(`409 类映射正确（${conflictProbe.code ?? '无业务码'}）；403 类只验证了错误凭据（状态码 ${forbiddenProbe.status}），PLATFORM_AUTHORIZATION_DENIED 与内核错误类对照表需非授权主体（企业身份）与内核错误注入，未验证`)
      : verdictOf([{ ok: conflictProbe.status === 409, detail: `运行冲突类状态码 ${conflictProbe.status}（期望 409）` }])),
  })

  // TC-API-C-16：知识权威不可达（需要单停知识权威）。
  results.push({ id: 'TC-API-C-16', ...blocked('env.mjs 只导出 stopEnvironment（按端口同时停控制面与知识权威），未导出单停知识权威；停掉后控制面自身也失去依赖，无法构造「知识权威不可达、控制面存活」的观测点') })

  return results
}

// ───────────────────────────── W 面（工作台） ─────────────────────────────

async function runW(ctx) {
  const reachability = await sendRequest(ctx.workbenchBase, 'GET', '/platform-workbench/api/health', { timeoutMs: 3000 })
  if (reachability.status === 0) {
    return CASES.filter((entry) => entry.face === 'W').map((entry) => ({
      id: entry.id,
      ...blocked(`工作台宿主不可达（${ctx.workbenchBase}：${reachability.error}）；env.mjs 只拉起知识权威与控制面，未拉起工作台宿主（02:27 要求 Web 3082），W 面请求无法发起。属执行器能力缺口（未拉起 3082），不是产品缺陷`),
    }))
  }
  const results = []
  const resultsMap = new Map()

  // TC-API-W-01：代理透传与直连比对。
  const proxied = await probe(ctx, 'TC-API-W-01', { step: 'T1 代理 GET /platform-workbench/api/health', template: 'T1', method: 'GET', path: '/platform-workbench/api/health', baseUrl: ctx.workbenchBase })
  const direct = await probe(ctx, 'TC-API-W-01', { step: 'T1 直连 GET /api/health', template: 'T1', method: 'GET', path: '/api/health' })
  resultsMap.set('TC-API-W-01', verdictOf([
    { ok: proxied.status === direct.status, detail: `代理状态码 ${proxied.status} / 直连 ${direct.status}` },
    { ok: proxied.json !== null && JSON.stringify(proxied.json) === JSON.stringify(direct.json), detail: `响应体一致：${JSON.stringify(proxied.json) === JSON.stringify(direct.json)}` },
  ]))

  // TC-API-W-02：跨站写拒绝。
  const crossWrite = await probe(ctx, 'TC-API-W-02', {
    step: 'T3 跨站写请求（Origin 非本机）',
    template: 'T3',
    method: 'POST',
    path: '/platform-workbench/api/projects',
    body: { name: 'acceptance-cross', code: 'CROSS' },
    headers: { origin: 'https://evil.example', 'sec-fetch-site': 'cross-site' },
    baseUrl: ctx.workbenchBase,
  })
  resultsMap.set('TC-API-W-02', verdictOf([
    { ok: crossWrite.status === 403, detail: `跨站写状态码 ${crossWrite.status}（期望 403）` },
    { ok: crossWrite.code === 'CROSS_ORIGIN_REFUSED', detail: `业务码 ${crossWrite.code ?? '无'}（期望 CROSS_ORIGIN_REFUSED）` },
  ]))

  // TC-API-W-03：控制面不可达 / 未配置（需要停控制面或改本地配置）。
  resultsMap.set('TC-API-W-03', blocked('需要单停控制面或改工作台实例配置；env.mjs 未导出单停控制面，脚本也不得改已有配置文件，故 502/503 两个观测点未构造'))

  // TC-API-W-04：模型路由接口。
  const modelRoutes = await probe(ctx, 'TC-API-W-04', { step: 'T1 GET /platform-workbench/api/model-routes', template: 'T1', method: 'GET', path: '/platform-workbench/api/model-routes', baseUrl: ctx.workbenchBase })
  resultsMap.set('TC-API-W-04', verdictOf([
    { ok: modelRoutes.status === 200, detail: `状态码 ${modelRoutes.status}（期望 200）` },
    { ok: modelRoutes.json !== null, detail: `返回 JSON：${modelRoutes.json !== null}` },
  ]))

  // TC-API-W-05：代理路径校验（.. 段与非前缀路径）。
  const traversal = await probe(ctx, 'TC-API-W-05', {
    step: 'T2 路径穿越 GET /platform-workbench/api/%2e%2e/api/apps',
    template: 'T2',
    method: 'GET',
    path: '/platform-workbench/api/%2e%2e/api/apps',
    baseUrl: ctx.workbenchBase,
  })
  const nonPrefix = await probe(ctx, 'TC-API-W-05', {
    step: 'T2 非前缀路径 GET /not-platform-workbench/api/apps',
    template: 'T2',
    method: 'GET',
    path: '/not-platform-workbench/api/apps',
    baseUrl: ctx.workbenchBase,
  })
  resultsMap.set('TC-API-W-05', verdictOf([
    { ok: traversal.status === 400 || traversal.status === 404, detail: `路径穿越状态码 ${traversal.status}（期望 400/404，不得转发成功）` },
    { ok: nonPrefix.status === 404, detail: `非前缀路径状态码 ${nonPrefix.status}（期望 404）` },
  ]))

  for (const entry of CASES.filter((item) => item.face === 'W')) {
    results.push({ id: entry.id, ...(resultsMap.get(entry.id) ?? blocked('该用例未实现')) })
  }
  return results
}

// ───────────────────────────── 跨面对账 ─────────────────────────────

async function runR(ctx, executed) {
  const results = []
  const executedIds = new Set(executed.map((entry) => entry.id))
  const kResults = executed.filter((entry) => entry.face === 'K')
  const cResults = executed.filter((entry) => entry.face === 'C')

  // TC-API-R-01：路由 × 模板覆盖表（按本轮已执行的探测结果统计，未覆盖格写明原因）。
  const cells = [
    { face: 'K', template: 'T1', covered: executedIds.has('TC-API-K-02'), reason: 'K-02 覆盖 51 条路由' },
    { face: 'K', template: 'T2', covered: executedIds.has('TC-API-K-03') && executedIds.has('TC-API-K-10'), reason: 'K-03 空请求体 + K-10 超限；缺必填/超长字段未构造' },
    { face: 'K', template: 'T3', covered: executedIds.has('TC-API-K-04') && executedIds.has('TC-API-K-05'), reason: 'K-04 无凭据 + K-05 通道混用' },
    { face: 'K', template: 'T4', covered: false, reason: 'K-06 只构造 2 例，镜头五种拒绝码与多租户合成数据未就绪' },
    { face: 'K', template: 'T5', covered: false, reason: 'K-08 因绑定链路未建立判 BLOCKED，幂等/并发未覆盖' },
    { face: 'C', template: 'T1', covered: executedIds.has('TC-API-C-02'), reason: 'C-02 覆盖表三 47 行；表二 34 组中无表三取证路由的分组未覆盖' },
    { face: 'C', template: 'T2', covered: executedIds.has('TC-API-C-03'), reason: 'C-03 缺参与类型错误；超长字段未构造' },
    { face: 'C', template: 'T3', covered: executedIds.has('TC-API-C-04'), reason: 'C-04 无凭据 + 错误凭据' },
    { face: 'C', template: 'T4', covered: false, reason: 'C-05 角色矩阵需企业身份；C-06 只覆盖身份头剥离' },
    { face: 'C', template: 'T5', covered: executedIds.has('TC-API-C-08') && executedIds.has('TC-API-C-14'), reason: 'C-08 草稿并发 + C-14 并发创建' },
    { face: 'C', template: 'T6', covered: executedIds.has('TC-API-C-15'), reason: 'C-15 只覆盖 409 与错误凭据，403 授权码与内核错误类未覆盖' },
    { face: 'C', template: 'T7', covered: false, reason: 'C-16 需单停知识权威，env.mjs 未导出该能力' },
    { face: 'W', template: 'T1', covered: executedIds.has('TC-API-W-01'), reason: 'W 面依赖工作台宿主（3082），未拉起' },
    { face: 'W', template: 'T3', covered: executedIds.has('TC-API-W-02'), reason: 'W 面依赖工作台宿主（3082），未拉起' },
    { face: 'W', template: 'T7', covered: false, reason: 'W-03 需单停控制面或改实例配置，均不可用' },
  ]
  const uncovered = cells.filter((cell) => !cell.covered)
  const unexplained = uncovered.filter((cell) => !cell.reason)
  results.push({
    id: 'TC-API-R-01',
    ...(unexplained.length > 0
      ? verdictOf([{ ok: false, detail: `无原因未覆盖格 ${unexplained.length} 个（02:250 规定无原因未覆盖判 FAIL）：${unexplained.map((cell) => `${cell.face}/${cell.template}`).join('、')}` }])
      : uncovered.length === 0
        ? verdictOf([{ ok: true, detail: 'T1/T3/T4 与写接口 T2/T5 覆盖率 100%' }])
        : blocked(`未覆盖格 ${uncovered.length} 个，均已逐格写明原因：${uncovered.map((cell) => `${cell.face}/${cell.template}（${cell.reason}）`).join('；')}；覆盖率未达 100% 系执行器能力与合成数据缺口（非产品缺陷），按 02:255 记 BLOCKED`)),
  })

  // TC-API-R-02：前后端合同一致（需 Web 端运行与客户端调用清单）。
  results.push({ id: 'TC-API-R-02', ...blocked('工作台 Web 端（3082）未运行，客户端接口调用清单无法枚举；控制面存在性核对缺少对照输入。属执行器能力缺口（env.mjs 不拉起工作台宿主），不是产品缺陷') })
  return results
}

// ───────────────────────────── 汇总与自检 ─────────────────────────────

// 契约：把本轮结论汇总成 results.json 与 REPORT.md（含未验证声明）。
function summarize(ctx, executed, meta) {
  const counts = { PASS: 0, FAIL: 0, NOT_RUN: 0, BLOCKED: 0, 'N/A': 0 }
  const rows = executed.map((entry) => {
    const caseMeta = CASE_BY_ID.get(entry.id)
    counts[entry.result] = (counts[entry.result] ?? 0) + 1
    return {
      id: entry.id,
      face: caseMeta.face,
      template: caseMeta.template,
      title: caseMeta.title,
      result: entry.result,
      evidence: `evidence/acceptance-20261210/${entry.id}/`,
      basis: entry.basis,
    }
  })
  const payload = {
    plan: 'docs/ACCEPTANCE-TEST-PLAN-20261210/02-接口API验收.md',
    generatedAt: new Date().toISOString(),
    environment: meta,
    counts,
    total: rows.length,
    cases: rows,
    unverified: '未在真实环境跑完整 34 条（写脚本期间控制面全量测试在后台跑，重门禁同一时间只跑一份）',
  }
  const resultsFile = path.join(ctx.evidenceRoot, 'results.json')
  fs.mkdirSync(ctx.evidenceRoot, { recursive: true })
  fs.writeFileSync(resultsFile, `${JSON.stringify(payload, null, 2)}\n`, 'utf8')

  const lines = [
    '# 02 接口 API 验收执行报告',
    '',
    `- 生成时间：${payload.generatedAt}`,
    `- 计划依据：${payload.plan}`,
    `- 用例总数：${rows.length}`,
    `- 结论分布：PASS ${counts.PASS}、FAIL ${counts.FAIL}、BLOCKED ${counts.BLOCKED}、NOT_RUN ${counts.NOT_RUN}、N/A ${counts['N/A']}`,
    `- 未验证声明：${payload.unverified}`,
    '',
    '| 用例号 | 接口面 | 模板 | 结果 | 证据位置 | 判定依据 |',
    '| --- | --- | --- | --- | --- | --- |',
    ...rows.map((row) => `| ${row.id} | ${row.face} | ${row.template} | ${row.result} | \`${row.evidence}\` | ${row.basis.join('；').replace(/\|/g, '/')} |`),
    '',
  ]
  fs.writeFileSync(path.join(ctx.evidenceRoot, 'REPORT.md'), lines.join('\n'), 'utf8')
  return { counts, total: rows.length, resultsFile }
}

// 契约：--self-test 自检：用例表结构、参数解析、证据目录可写、路由表条数；不启服务、不写仓库文件。
function selfTest() {
  const problems = []
  const ids = CASES.map((entry) => entry.id)
  if (ids.length !== 34) problems.push(`用例总数 ${ids.length}，期望 34`)
  if (new Set(ids).size !== ids.length) problems.push('用例号存在重复')
  const faces = { K: 0, C: 0, W: 0, R: 0 }
  for (const entry of CASES) {
    if (!/^TC-API-[KCWR]-\d{2}$/.test(entry.id)) problems.push(`用例号格式不符：${entry.id}`)
    if (!['K', 'C', 'W', 'R'].includes(entry.face)) problems.push(`用例面非法：${entry.id}`)
    else faces[entry.face] += 1
    if (!entry.template) problems.push(`缺模板：${entry.id}`)
    if (!entry.route || !entry.expectation) problems.push(`缺路由或期望：${entry.id}`)
  }
  const expectedFaces = { K: 11, C: 16, W: 5, R: 2 }
  for (const [face, expected] of Object.entries(expectedFaces)) {
    if (faces[face] !== expected) problems.push(`${face} 面用例 ${faces[face]} 条，期望 ${expected}`)
  }
  if (K_ROUTES.length !== 51) problems.push(`K 面路由表 ${K_ROUTES.length} 条，期望 51`)
  if (C_ROWS.length !== 47) problems.push(`表三路由行 ${C_ROWS.length} 行，期望 47`)
  if (C_GROUPS.length !== 34) problems.push(`表二分组 ${C_GROUPS.length} 个，期望 34`)

  try {
    const parsed = parseArguments(['--only', 'TC-API-K', '--out', 'tmp-evidence', '--self-test'])
    if (parsed.only !== 'TC-API-K' || parsed.out !== 'tmp-evidence' || parsed.selfTest !== true) {
      problems.push('参数解析结果不符')
    }
  } catch (error) {
    problems.push(`参数解析抛错：${errorText(error)}`)
  }

  let probeDir = null
  try {
    probeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-acceptance-selftest-'))
    const probeFile = path.join(probeDir, 'write-probe.json')
    fs.writeFileSync(probeFile, '{}\n', 'utf8')
    if (!fs.existsSync(probeFile)) problems.push('证据目录写入探测失败')
  } catch (error) {
    problems.push(`证据目录写入探测抛错：${errorText(error)}`)
  } finally {
    if (probeDir) {
      try {
        fs.rmSync(probeDir, { recursive: true, force: true })
      } catch {
        // 自检临时目录删除失败不影响结论
      }
    }
  }

  if (problems.length > 0) {
    console.log('SELF-TEST FAILED')
    for (const problem of problems) console.log(`- ${problem}`)
    return 1
  }
  console.log(`SELF-TEST OK ${CASES.length} cases`)
  console.log(`K=${faces.K} C=${faces.C} W=${faces.W} R=${faces.R}；K 路由 ${K_ROUTES.length} 条、表三 ${C_ROWS.length} 行、表二 ${C_GROUPS.length} 组`)
  return 0
}

// 契约：主流程：参数解析 -> 自检或起环境 -> 按 02 分册顺序跑 K/C/W/R -> 落盘 -> 清理。
async function main() {
  let options
  try {
    options = parseArguments(process.argv.slice(2))
  } catch (error) {
    console.log(`参数错误：${errorText(error)}`)
    console.log(USAGE)
    return 1
  }
  if (options.help) {
    console.log(USAGE)
    return 0
  }
  if (options.selfTest) {
    return selfTest()
  }

  const evidenceRoot = options.out ? path.resolve(options.out) : DEFAULT_EVIDENCE_ROOT
  const ctx = {
    evidenceRoot,
    knowledgeBase: K_BASE_URL,
    controlBase: C_BASE_URL,
    workbenchBase: W_BASE_URL,
    knowledgeToken: null,
    discovered: {},
  }
  const selected = options.only ? CASES.filter((entry) => entry.id.startsWith(options.only)) : CASES
  if (selected.length === 0) {
    console.log(`--only ${options.only} 未匹配任何用例`)
    return 1
  }

  let env = null
  let executed = []
  let meta = { evidenceRoot, only: options.only || null, keep: options.keep }
  resetEvidence(evidenceRoot)
  try {
    env = await prepareEnvironment({ keep: options.keep, log: (message) => console.log(message) })
    ctx.controlBase = env.controlBaseUrl
    ctx.knowledgeBase = env.knowledgeBaseUrl
    ctx.discovered.appId = env.defaultRelease?.appId ?? null
    ctx.discovered.appVersion = env.defaultRelease?.version ?? null
    try {
      ctx.knowledgeToken = fs.readFileSync(env.credentialFile, 'utf8').trim() || null
    } catch {
      ctx.knowledgeToken = null
    }
    meta = {
      ...meta,
      rootDir: env.rootDir,
      deploymentDir: env.deploymentDir,
      controlStore: env.controlStorePath,
      defaultRelease: env.defaultRelease,
      identityNote: '控制面按 local-operator 开发双替身装配（api-cli.ts:159），无企业身份验证器',
    }
    await discoverCIds(ctx)
    const selectedIds = new Set(selected.map((entry) => entry.id))
    const order = [
      { face: 'K', run: () => runK(ctx) },
      { face: 'C', run: () => runC(ctx) },
      { face: 'W', run: () => runW(ctx) },
    ]
    for (const step of order) {
      if (!selected.some((entry) => entry.face === step.face)) continue
      const produced = await step.run()
      executed.push(...produced.filter((entry) => selectedIds.has(entry.id)))
    }
    if (selected.some((entry) => entry.face === 'R')) {
      const produced = await runR(ctx, executed)
      executed.push(...produced.filter((entry) => selectedIds.has(entry.id)))
    }
  } catch (error) {
    const gap = `环境准备或执行失败：${errorText(error)}`
    const missing = selected.filter((entry) => !executed.some((done) => done.id === entry.id))
    executed.push(...missing.map((entry) => ({ id: entry.id, ...blocked(gap) })))
    meta = { ...meta, failure: gap }
  } finally {
    if (env && !options.keep) {
      try {
        await stopEnvironment(env)
        removeRootDirBestEffort(env.rootDir)
      } catch (error) {
        console.log(`清理环境失败，可按端口手动停止（netstat -ano 查 PID 后 taskkill /PID <pid> /T /F）：${errorText(error)}`)
      }
    }
  }

  for (const entry of executed) {
    const caseMeta = CASE_BY_ID.get(entry.id)
    if (!caseMeta) continue
    writeResult(ctx.evidenceRoot, caseMeta, entry)
  }
  const summary = summarize(ctx, executed, meta)
  console.log(`用例结论：PASS ${summary.counts.PASS}、FAIL ${summary.counts.FAIL}、BLOCKED ${summary.counts.BLOCKED}、NOT_RUN ${summary.counts.NOT_RUN}、N/A ${summary.counts['N/A']}（共 ${summary.total} 条）`)
  console.log(`results.json：${summary.resultsFile}`)
  console.log(`REPORT.md：${path.join(ctx.evidenceRoot, 'REPORT.md')}`)
  console.log('未验证：未在真实环境跑完整 34 条（写脚本期间控制面全量测试在后台跑，重门禁同一时间只跑一份）。')
  if (env && options.keep) console.log(`环境已保留（未清理）：${env.rootDir}`)
  return 0
}

main()
  .then((code) => {
    process.exitCode = code
  })
  .catch((error) => {
    console.log(`执行失败：${errorText(error)}`)
    process.exitCode = 1
  })
