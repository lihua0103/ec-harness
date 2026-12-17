// TRN-05 发队形/单 Run 入口。按 formation-service.ts start 的真实代码口径发请求体：
// - FormationStartInput.formationId 只是队形实例号（缺省 form-<uuid>），不选择队形种类；
//   种类由 formationForScenario(scenario) 决定——dvp.produce 带 coauthorStructure，恒为 coauthor。
// - 要走 single-direct 必须显式给 plan。但 start 在解析后立即 assertRoleBounds：dvp.produce 的
//   requiredRoles = ['clinical.dm-programmer','clinical.qc']，单步 single-direct 计划只含前者，
//   必被 SCENARIO_REQUIRED_ROLE_MISSING 拒绝（角色字典未注入时 roleExists 恒真，唯独必备角色
//   下限是硬校验）。本模块仍照代码把该请求发出去并带回拒绝原文；调用方随后回落为同一工单上的
//   普通单 Run（POST /api/works/{workId}/runs，带 inputArtifacts 类型声明），这是「单 Run」
//   的可执行形态，回落事实原样进摘要，不冒充 single-direct。
// 输出工件名用 ASCII 标识符：parseOrchestrationPlan 的标识符正则不含中文/空格
// （planFromScenario 的合著步骤本就只用 lead-draft 等 ASCII 名）。
import { errorText } from '../run-live/api.mjs'

export const DVP_SCENARIO_ID = 'dvp.produce'
export const DVP_INPUT_ARTIFACTS = ['dvp_check_sheet', 'check_rule_sheet']

// 契约：合著臂的请求体——场景号即可，队形种类由场景声明推导（scenarios.v1.ts dvp.produce）。
export function coauthorStartBody() {
  return { scenarioId: DVP_SCENARIO_ID }
}

// 契约：single-direct 臂的显式计划（schema dsh.orchestration-plan/1 封闭键集）。
// 完成条件按控制面生成口径只允许 p-<stepId>（predicateRegistryRevision = control-generated/1）。
export function singleDirectPlan(planId) {
  return {
    schema: 'dsh.orchestration-plan/1',
    planId,
    version: 1,
    scenarioId: DVP_SCENARIO_ID,
    predicateRegistryRevision: 'control-generated/1',
    steps: [{
      stepId: 'execute',
      roleId: 'clinical.dm-programmer',
      dependsOn: [],
      inputs: [...DVP_INPUT_ARTIFACTS],
      outputs: ['dvp-candidate-workbook', 'rule-diagnosis', 'case-candidates'],
      alternativeTools: [],
      evidenceRefs: [],
      doneWhen: { predicateIds: ['p-execute'] },
      budget: { tokens: 1000, durationMs: 60000 },
      started: false,
    }],
    budget: { maxSteps: 16, maxTokens: 100000, maxDurationMs: 600000, maxRetries: 1, maxConcurrency: 4 },
  }
}

// 契约：single-direct 臂的请求体（预期被 SCENARIO_REQUIRED_ROLE_MISSING 拒绝，拒绝原文带回）。
export function singleStartBody(planId) {
  return { scenarioId: DVP_SCENARIO_ID, plan: singleDirectPlan(planId) }
}

// 契约：POST /api/works/{workId}/formation，原样返回 { status, json }。
async function postFormation(api, workId, body) {
  return api.request('POST', `/api/works/${encodeURIComponent(workId)}/formation`, body)
}

// 契约：按臂发起执行。coauthor：直接发合著请求体，2xx 即成功（返回 kind='formation'）。
// single：先发显式 single-direct 计划；被拒（非 2xx）则回落普通单 Run——请求体先带
// scenario+inputArtifacts 类型声明，被拒再退到裸 { input }。返回：
// { kind: 'formation'|'plain-run', runId?, formationView?, attempts[], notes[] }。
export async function launchArm(api, workId, arm, goal, roundStamp) {
  const notes = []
  if (arm === 'coauthor') {
    const body = coauthorStartBody()
    const response = await postFormation(api, workId, body)
    notes.push(`POST formation HTTP ${response.status}`)
    if (response.status >= 300) {
      throw new Error(`合著队形发起被拒 HTTP ${response.status}：${JSON.stringify(response.json)?.slice(0, 300)}`)
    }
    return { kind: 'formation', formationView: response.json, attempts: [{ body: { scenarioId: body.scenarioId }, status: response.status }], notes }
  }
  if (arm !== 'single') {
    throw new Error(`未知臂 ${arm}`)
  }
  const planId = `plan-trn05-single-${roundStamp}`
  const body = singleStartBody(planId)
  const formationResponse = await postFormation(api, workId, body)
  const rejection = JSON.stringify(formationResponse.json)?.slice(0, 300) ?? ''
  notes.push(`POST formation(single-direct plan) HTTP ${formationResponse.status} ${rejection}`)
  if (formationResponse.status < 300) {
    // 按当前控制面代码不该发生（必备角色下限会拒单步计划）；真发生了就照实按队形执行。
    return { kind: 'formation', formationView: formationResponse.json, attempts: [{ planId, status: formationResponse.status }], notes }
  }
  notes.push('队形级 single-direct 计划被 assertRoleBounds 拒绝，本臂实际是普通单 Run')
  notes.push(`拒绝原文：HTTP ${formationResponse.status} ${rejection}`)
  const withDeclaration = {
    input: { goal },
    scenario: DVP_SCENARIO_ID,
    inputArtifacts: [...DVP_INPUT_ARTIFACTS],
  }
  const declared = await api.createRun(workId, withDeclaration)
  if (declared.status < 300) {
    const runId = declared.json?.runId ?? declared.json?.id ?? declared.json?.snapshot?.runId ?? null
    if (!runId) {
      throw new Error(`普通单 Run 已接受（HTTP ${declared.status}）但响应缺 runId`)
    }
    return {
      kind: 'plain-run',
      runId,
      attempts: [{ planId, status: formationResponse.status }, { body: 'input+scenario+inputArtifacts', status: declared.status }],
      notes,
    }
  }
  notes.push(`带场景/输入工件声明的单 Run 被拒 HTTP ${declared.status}：${JSON.stringify(declared.json)?.slice(0, 200)}，退回裸 input`)
  const bare = await api.createRun(workId, { input: { goal } })
  if (bare.status >= 300) {
    throw new Error(`普通单 Run 两次发起均被拒（声明 HTTP ${declared.status} / 裸 HTTP ${bare.status}）：${errorText(new Error(JSON.stringify(bare.json)?.slice(0, 200) ?? ''))}`)
  }
  const runId = bare.json?.runId ?? bare.json?.id ?? bare.json?.snapshot?.runId ?? null
  if (!runId) {
    throw new Error(`普通单 Run 已接受（HTTP ${bare.status}）但响应缺 runId`)
  }
  return {
    kind: 'plain-run',
    runId,
    attempts: [{ planId, status: formationResponse.status }, { body: 'input+scenario+inputArtifacts', status: declared.status }, { body: 'input', status: bare.status }],
    notes,
  }
}
