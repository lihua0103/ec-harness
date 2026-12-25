/** QA-01/02/03（2026-12-22）错误呈现层回归：首屏人话、原文只进默认关闭的技术详情（路径脱敏）、
 *  网络失败映射人话、401/403/404 句式不破坏、formation 降级原因可见。 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { PlatformApiError, describeCode, errorDetail, errorDisplay, errorText, friendlyFromDetail } from '../src/api.js'
import { classifyRunSessionFailure } from '../src/client/session-run-association.js'
import { accessStateFrom, restoreFailureTerminal } from '../src/client/host-hardening.js'
import { WORKBENCH_CSS } from '../src/client/styles.js'

const here = fileURLToPath(new URL('.', import.meta.url))
const read = (relative: string): string => readFileSync(here + relative, 'utf8')
const pageSource = read('../src/client/WorkbenchPage.tsx')
const workIndexSource = read('../src/client/work-index.tsx')
const useWorkIndexSource = read('../src/client/use-work-index.ts')
const formationSource = read('../src/client/formation-panel.tsx')

test('QA-01: control-plane error codes render as one human sentence, never the raw code', () => {
  const blocked = errorText(new PlatformApiError('SUBJECT_DATA_BLOCKED', 403, 'plan=cf091b8e workspace=D:\\tmp'))
  assert.equal(blocked.includes('SUBJECT_DATA_BLOCKED'), false)
  assert.equal(blocked.includes('plan='), false)
  assert.match(blocked, /受试者数据访问被平台策略阻止/)
  assert.match(errorText(new PlatformApiError('TRAINING_SERVICE_UNAVAILABLE', 503)), /平台服务暂不可用/)
  assert.match(errorText(new PlatformApiError('WORK_REVISION_STALE', 409)), /已被他人修改/)
  assert.equal(
    errorText(new PlatformApiError('TOTALLY_UNKNOWN_CODE', 500, 'stack D:\\x')).includes('TOTALLY_UNKNOWN_CODE'),
    false,
    'unknown codes stay generic',
  )
  assert.equal(errorText(new PlatformApiError('TOTALLY_UNKNOWN_CODE', 500)).includes('D:\\'), false)
  // 诊断字段保留原文（经 errorDetail），不在首屏。
  assert.match(errorDetail(new PlatformApiError('SUBJECT_DATA_BLOCKED', 403, 'plan=cf091b8e')), /SUBJECT_DATA_BLOCKED/)
  assert.match(describeCode('SUBJECT_DATA_BLOCKED'), /受试者数据/)
  assert.equal(describeCode(''), '')
})

test('QA-02: network failures map to a friendly sentence and keep a retry affordance', () => {
  assert.match(errorText(new TypeError('Failed to fetch')), /无法连接平台服务/)
  assert.match(errorText(new TypeError('fetch failed')), /无法连接平台服务/)
  assert.match(errorText(new TypeError('network error at ECONNRESET')), /无法连接平台服务/)
  // 普通本地 Error 的中文消息不被改写；纯码形态的消息也不外露。
  assert.equal(errorText(new Error('本地校验失败')), '本地校验失败')
  assert.equal(errorText(new Error('RUN_GOAL_REQUIRED')), '平台操作未完成，请稍后重试。')
  // 首页工作列表：错误展示带重试按钮；hook 暴露 retry()。
  assert.match(workIndexSource, /onClick=\{\(\) => index\.retry\(\)\}/, 'the index offers a visible retry')
  assert.equal((workIndexSource.match(/index\.retry\(\)/g) ?? []).length, 2, 'retry sits on both error surfaces')
  assert.match(useWorkIndexSource, /retry\(\): void/, 'the hook exposes retry()')
  assert.match(useWorkIndexSource, /setServerError\(errorText\(reason\)\)/, 'errors are the friendly text, no raw prefix')
  assert.doesNotMatch(useWorkIndexSource, /home\.loadError/, 'the 「Failed to fetch」 prefix composition is gone')
})

test('QA-01: 401/403/404 sentences keep their shape without embedding the raw code', () => {
  const denied = accessStateFrom(new PlatformApiError('APP_NOT_AUTHORIZED', 403, 'secret detail'))
  assert.match(denied.message, /该请求被服务端拒绝/)
  assert.equal(denied.message.includes('APP_NOT_AUTHORIZED'), false)
  assert.equal(denied.message.includes('secret detail'), false)
  assert.equal(denied.retry, false)
  const missing = accessStateFrom(new PlatformApiError('WORK_NOT_FOUND', 404))
  assert.match(missing.message, /不可见或已不存在/)
  assert.equal(missing.message.includes('WORK_NOT_FOUND'), false)
  // unknown-session 分类仍然可用（走 errorDetail 原文，不再受人话化影响）。
  assert.equal(restoreFailureTerminal(new Error('unknown session synthetic')), true)
  assert.equal(restoreFailureTerminal(new PlatformApiError('OTHER', 500)), false)
})

test('QA-01: ErrorBox renders the technical details collapsed and path-redacted', () => {
  assert.match(pageSource, /<details className="ec-wb-chat-tech">[\s\S]{0,160}<summary>\{t\('runConversation\.technicalDetails'\)\}[\s\S]{0,120}<pre>\{display\.detail\}<\/pre>/)
  assert.equal(/<details[^>]*\bopen\b/.test(pageSource.slice(pageSource.indexOf('function ErrorBox'), pageSource.indexOf('function ErrorBox') + 900)), false)
  // details 门按派生 detail 判断（不是只判 technical prop）。
  assert.match(pageSource, /\{display\.detail\s*\?/)
  // CSS: 折叠详情与脱敏是统一呈现的一部分。
  assert.match(WORKBENCH_CSS, /\.ec-wb-chat-tech/)
})

test('CR-01: error seats carry the raw error through technical and ErrorBox derives the human line', () => {
  // 至少两处调用方显式传 technical（中心读取路径/成果读取）。
  assert.equal((pageSource.match(/technical=\{contextError\.detail\}/g) ?? []).length, 1)
  assert.equal((pageSource.match(/technical=\{artifactsError\.detail\}/g) ?? []).length, 1)
  // ErrorBox 统一走 errorDisplay：前缀：CODE: detail / CODE: detail / 人话 都能解析；
  // 首屏只出人话（前缀保留），details 门按派生 detail 判断。
  assert.match(pageSource, /const display = errorDisplay\(message, technical, \(value\) => redactLocalPaths\(value\)\)/)
  assert.match(pageSource, /<p>\{display\.text\}<\/p>/)
  assert.equal(pageSource.includes('CODE_LIKE_MESSAGE_PATTERN'), false, '行首锚定检测已移除')
  // 持有原文的座位已改存 errorDetail（原文不再被 errorText 提前剥掉）。
  assert.match(pageSource, /setLoadError\(errorDetail\(reason\)\)/)
  assert.match(pageSource, /setRunsError\(errorDetail\(reason\)\)/)
  assert.match(pageSource, /setError\(errorDetail\(reason\)\)/, 'the console run-info seat keeps the raw for details')
  assert.equal(pageSource.includes('classifyRunSessionFailure(errorText(reason))'), false)
  // 会话视图 loadError/sendError 走人话 + 折叠技术详情。
  const view = read('../src/client/run-conversation-view.tsx')
  assert.match(view, /setError\(errorDetail\(reason\)\)/)
  assert.match(view, /friendlyFromDetail\(error\)/)
  assert.match(view, /<pre>\{redactLocalPaths\(error, locale\)\}/)
  assert.match(view, /friendlyFromDetail\(sendError\)/)
})

test('CR-01: errorDisplay keeps prefixes but never lets codes/details/paths reach the first screen', () => {
  const BS = String.fromCharCode(92)
  const redact = (text: string): string => text.replace(/(?<![A-Za-z0-9])[A-Za-z]:[\\/][^\s"'`<>|,，。；;）)]+/g, '工作区内路径')
  const raw = '无法读取运行记录：SUBJECT_DATA_BLOCKED: plan=x D:' + BS + 'tmp' + BS + 'a'
  const prefixed = errorDisplay(raw, undefined, redact)
  assert.match(prefixed.text, /无法读取运行记录：/)
  assert.match(prefixed.text, /受试者数据访问被平台策略阻止/, 'prefix + human sentence on the first screen')
  for (const leaked of ['SUBJECT_DATA_BLOCKED', 'plan=x', 'D:' + BS]) {
    assert.equal(prefixed.text.includes(leaked), false, `first screen must not contain ${leaked}`)
  }
  assert.ok(prefixed.detail, 'the technical detail is derived from the raw message')
  assert.equal(prefixed.detail?.includes('SUBJECT_DATA_BLOCKED: plan=x'), true)
  assert.equal(prefixed.detail?.includes('D:' + BS), false, 'the detail itself is path-redacted')
  assert.match(prefixed.detail ?? '', /工作区内路径/)
  // 前缀：CODE（无 detail）同样解析。
  const bare = errorDisplay('无法读取成果：CODE', undefined, redact)
  assert.equal(bare.text, '无法读取成果：平台操作未完成，请稍后重试。')
  assert.equal(bare.detail, '无法读取成果：CODE')
  // 纯人话 message（无码、无 technical）→ 原样，且不渲染 details。
  const human = errorDisplay('无法读取运行记录：平台操作未完成，请稍后重试。', undefined, redact)
  assert.equal(human.text, '无法读取运行记录：平台操作未完成，请稍后重试。')
  assert.equal(human.detail, undefined)
  // technical 优先作为 detail 原文。
  const withTechnical = errorDisplay('无法读取运行信息：平台操作未完成，请稍后重试。', 'RAW_CODE: x', redact)
  assert.equal(withTechnical.text, '无法读取运行信息：平台操作未完成，请稍后重试。')
  assert.equal(withTechnical.detail, 'RAW_CODE: x')
})

test('CR-01 (r3): network errors map to human Chinese in errorDisplay and friendlyFromDetail', () => {
  const redact = (text: string): string => text
  const prefixedNet = errorDisplay('无法读取运行记录：Failed to fetch', undefined, redact)
  assert.equal(prefixedNet.text, '无法读取运行记录：无法连接平台服务，请稍后重试。')
  assert.equal(prefixedNet.text.includes('Failed to fetch'), false)
  assert.equal(prefixedNet.detail, undefined)
  const bareNet = errorDisplay('Failed to fetch', undefined, redact)
  assert.equal(bareNet.text, '无法连接平台服务，请稍后重试。')
  assert.equal(bareNet.detail, undefined)
  for (const raw of ['Failed to fetch', 'fetch failed', 'network error at ECONNRESET']) {
    assert.equal(friendlyFromDetail(raw), '无法连接平台服务，请稍后重试。', raw)
  }
})

test('CR-02 (r3): bare CODE: detail is matched as a code first — the code never becomes the prefix', () => {
  const redact = (text: string): string => text
  const result = errorDisplay('E_DVP: INTERNAL STACK', undefined, redact)
  assert.equal(result.text, '平台操作未完成，请稍后重试。')
  assert.equal(result.text.includes('E_DVP'), false)
  assert.equal(result.text.includes('INTERNAL STACK'), false)
  assert.equal(result.detail, 'E_DVP: INTERNAL STACK')
  const bareCode = errorDisplay('E_DVP', undefined, redact)
  assert.equal(bareCode.text, '平台操作未完成，请稍后重试。')
  assert.equal(bareCode.detail, 'E_DVP')
})

test('CR-01: friendlyFromDetail maps code-shaped raw to human and leaves prose alone', () => {
  assert.match(friendlyFromDetail('SUBJECT_DATA_BLOCKED: plan=x'), /受试者数据访问被平台策略阻止/)
  assert.equal(friendlyFromDetail('SUBJECT_DATA_BLOCKED: plan=x').includes('SUBJECT_DATA_BLOCKED'), false)
  assert.equal(friendlyFromDetail('本地校验失败'), '本地校验失败')
  assert.equal(friendlyFromDetail(''), '')
})

test('CR-02: the run-session fallback keeps raw codes out of the first screen', () => {
  const BS = String.fromCharCode(92)
  const failure = classifyRunSessionFailure('WEIRD_DEPLOY_CODE: raw detail at D:' + BS + 'tmp' + BS + 'w')
  assert.match(failure.reason, /平台操作未完成/)
  assert.equal(failure.reason.includes('WEIRD_DEPLOY_CODE'), false)
  assert.equal(failure.reason.includes('raw detail'), false)
  assert.equal(failure.technical?.includes('WEIRD_DEPLOY_CODE'), true, 'the raw stays available collapsed')
  assert.equal(failure.technical?.includes('D:'), false, 'paths are redacted in the technical block')
  // 渲染座位：run-unavailable 与 viewError 都把原文放进默认关闭的技术详情。
  assert.match(pageSource, /runUnavailable\.technical\s*\?[\s\S]{0,260}<details className="ec-wb-chat-tech">/)
  assert.match(pageSource, /viewErrorTechnical\s*\?[\s\S]{0,260}<details className="ec-wb-chat-tech">/)
  assert.match(pageSource, /setViewErrorTechnical\(failure\.technical \?\? ''\)/)
})

test('QA-03: formation degradation rows show a human reason with a collapsed raw detail', () => {
  assert.match(formationSource, /view\.steps\.find\(\(step\) => step\.stepId === record\.stepId\)\?\.lastReason/)
  assert.match(formationSource, /describeCode\(lastReason\)/, 'the human reason comes from the shared mapper')
  assert.match(formationSource, /<details className="ec-wb-chat-tech">[\s\S]{0,200}<pre>\{redactLocalPaths\(lastReason, locale\)\}/, 'raw reason stays collapsed + redacted')
  assert.equal(/<details[^>]*\bopen\b/.test(formationSource), false)
  // 真实响应字段已在客户端类型上声明（control service.formationViewWithStepRuns 补齐）。
  const api = read('../src/api.ts')
  assert.match(api, /readonly lastReason\?: string \| null/)
  assert.match(api, /readonly runId\?: string \| null/)
})
