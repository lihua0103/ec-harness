// 知识权威 HTTP 客户端（header 通道）：临时凭据注入 Authorization，主体/种类走转发头，
// 与 packages/platform-knowledge/src/http.ts 的 headerIdentityAuthenticator 合同一致。
// 安全边界：token 只存在于闭包与请求头，不打印、不进报告；响应 JSON 由调用方决定取舍，
// 本模块不做打码（知识权威路由返回的都是标识与计数，凭据不出现在响应里）。
// 预算：每次 POST 计入动作预算（KNOWLEDGE_LOOP_BUDGET_EXCEEDED），失败不重试（由调用方裁决）。

// 契约：构造绑定知识权威根地址的客户端；token 必给（来自隔离环境临时凭据文件）。
// subject/kind 是转发头主体（x-dsh-subject / x-dsh-kind），主体身份完全来自这里，不来自请求体；
// 个别路由要求特定主体种类（模板注册仅限操作者），post 的第三参按路由覆盖，缺省用 kind。
export function createKnowledgeClient({ baseUrl, token, subject, kind = 'service', budget, fetchImpl = globalThis.fetch }) {
  if (!baseUrl || !token) {
    throw new Error('KNOWLEDGE_LOOP_CLIENT_INVALID: 缺少知识权威地址或临时凭据')
  }
  async function post(routePath, body, effectiveKind = kind) {
    budget.consumeAction(`knowledge ${routePath}`)
    const response = await fetchImpl(`${baseUrl}${routePath}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${token}`,
        'x-dsh-subject': subject,
        'x-dsh-kind': effectiveKind,
      },
      body: JSON.stringify(body ?? {}),
    })
    let json = null
    try {
      json = await response.json()
    } catch {
      json = null
    }
    return { status: response.status, json }
  }
  return {
    post,
    // H03-04 审核面：候选只读清单（CANDIDATE/ACTIVE，context 按主体租户收敛）。
    listReviewCandidates(context) {
      return post('/review/candidates', { context })
    },
    // H03-04 操作者验收命令（证据闸在平台服务内，本脚本不自批）。
    acceptReviewCandidate(candidateId, expectedRevision, context) {
      return post('/review/candidates/accept', { candidateId, expectedRevision, context })
    },
    // 操作者证据验收：按提交的验收规格与证据临时构建验证套件并执行（仅 operator 主体可调；
    // 证据 sha256 由权威服务端按规范化 JSON 计算，本脚本只上行已解析文档）。
    operatorAcceptance(payload) {
      return post('/acceptance/operator', payload, 'operator')
    },
    // KNW-22 学习个案：清单（status=PENDING 取沉淀来源）与开案（无 PENDING 时以真实 R1 事件开案）。
    listLearningCases(context, status) {
      return post('/learning/cases/list', { context, ...(status !== undefined ? { status } : {}) })
    },
    openLearningCase(context, sourceEvent, hypothesisKey) {
      return post('/learning/cases/open', { context, sourceEvent, hypothesisKey })
    },
    // ADR-0005 D3/D4 沉淀通道（dm_dvp_knowledge_capture 工具的最终落点）：capture-safe 输入形状。
    captureSafeAbstract(context, input, sourceRunId) {
      return post('/learning/capture-safe', { context, input, ...(context.pluginId === 'dm-dvp' ? { sourceRunId } : {}) })
    },
    // H01-02 模板注册表：注册已交付母本（仅限操作者主体）与读取生效母本（对比基线核验）。
    registerTemplate({ pluginId, assetBase64, sha256, note }) {
      return post('/templates/register', { pluginId, assetBase64, sha256, ...(note !== undefined ? { note } : {}) }, 'operator')
    },
    templateLatest(pluginId) {
      return post('/templates/latest', { pluginId })
    },
    // 候选自动验证泵（仅 operator/service）：有界执行待验证候选，激活由平台事务完成。
    drainValidationTasks(limit = 20) {
      return post('/validation/tasks/drain', { limit })
    },
    // 控制面只读供数：运行知识引用事实（检索账无 HTTP 路由时的只读旁证）。
    runCitationFacts(runId) {
      return post('/citations', { runId })
    },
  }
}
