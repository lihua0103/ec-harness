/** P0 chat-first（2026-12-22）回归：首屏任务摘要不露内部字段、会话流是 chat 形态、
 *  右栏默认收起、极矮容器降级。纯函数优先（goalTaskSummary / chatStream），源码合同
 *  锁住默认收起与 CSS 规则；i18n key 两语言同步有 parity 检查。 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { goalTaskSummary } from '../src/view-models/run-overview.js'
import { chatStream, conversationStatusText, redactLocalPaths } from '../src/client/run-conversation.js'
import { briefEventReason } from '../src/client/work-brief.js'
import { t, type CopyKey } from '../src/client/i18n.js'
import { WORKBENCH_CSS } from '../src/client/styles.js'
import type { RunConversationItem } from '../src/api.js'

const here = fileURLToPath(new URL('.', import.meta.url))
const read = (relative: string): string => readFileSync(here + relative, 'utf8')

const overviewSource = read('../src/client/run-overview-panel.tsx')
const briefSource = read('../src/client/work-brief.tsx')
const viewSource = read('../src/client/run-conversation-view.tsx')

test('goalTaskSummary strips the project prefix and extracts the task segment', () => {
  const goal = '【项目】SHC-2026-01（projectId=proj_9f2c1）【任务】对 SVELTE-217-202 建立独立 ALS，逻辑留白。'
  const summary = goalTaskSummary(goal)
  assert.equal(summary.includes('projectId'), false, 'projectId never leaks into the summary')
  assert.equal(summary.includes('【项目】'), false, 'the project prefix is stripped')
  assert.match(summary, /对 SVELTE-217-202 建立独立 ALS/)
})

test('CR-05: an empty task segment never falls back to the whole task book; halfwidth parens strip too', () => {
  assert.equal(goalTaskSummary('【项目】X（projectId=p1）【任务】【约束】不得外发的内部约束原文'), '', 'no【约束】leak')
  assert.equal(goalTaskSummary('【项目】X (projectId=p1)【任务】建立 ALS'), '建立 ALS', 'halfwidth parens strip')
  // 无【任务】段的目标按产品规格回退为剥前缀后的前 120 字（CR-05 只禁止【任务】段存在但为空时的回退）。
  assert.match(goalTaskSummary('没有结构段的普通目标。'), /普通目标/)
})

test('goalTaskSummary flattens whitespace, truncates at ~120 chars and tolerates junk', () => {
  const long = `【任务】${'长'.repeat(300)}`
  const truncated = goalTaskSummary(long)
  assert.ok(truncated.length <= 121, `truncated to ~120 chars, got ${truncated.length}`)
  assert.ok(truncated.endsWith('…'))
  assert.equal(goalTaskSummary('  \n 目标只有一行，没有任务段。 \n '), '目标只有一行，没有任务段。')
  assert.equal(goalTaskSummary(undefined), '')
  assert.equal(goalTaskSummary(42), '')
  assert.equal(goalTaskSummary('【项目】X（projectId=p1）'), '', 'a goal of only the project prefix extracts nothing')
})

test('chatStream turns the projection into a chat stream without internal fields', () => {
  const items: RunConversationItem[] = [
    { seq: 1, kind: 'input', text: '【项目】P（projectId=proj_x）【任务】建立 ALS' },
    { seq: 2, kind: 'status', status: 'RUNNING' },
    { seq: 3, kind: 'step', stepId: 'contribute-5', roleId: 'clinical.medical', status: 'not-started', text: '步骤 contribute-5 · 岗位 clinical.medical · 未启动' },
    { seq: 4, kind: 'activity', status: 'tool-call', text: '调用工具 query_cohort({"projectId":"proj_x"})' },
    { seq: 5, kind: 'activity', status: 'tool-result', text: '{"rows":42}' },
    { seq: 6, kind: 'activity', status: 'text', text: '正在汇总结果。' },
    { seq: 7, kind: 'result', text: '独立 ALS 已生成。' },
    { seq: 8, kind: 'failure', text: 'E_DVP: 内部堆栈', errorCode: 'E_DVP' },
  ]
  const entries = chatStream(items, 'zh-CN')
  const user = entries[0]
  assert.equal(user.kind, 'user')
  assert.equal(user.text.includes('projectId'), false, 'the user bubble never shows projectId')
  assert.match(user.text, /建立 ALS/)
  assert.equal(entries[1].kind, 'divider')
  assert.equal(entries[1].text, '运行中', 'status becomes a human separator')
  assert.equal(entries[2].kind, 'divider')
  assert.equal(entries[2].text.includes('contribute-5'), false, 'stepId stays out of the stream text')
  assert.equal(entries[2].text.includes('clinical.medical'), false, 'roleId stays out of the stream text')
  assert.equal(entries[2].text, '未启动', 'the step divider is the humanized state, not the raw step line')
  const tools = entries[3]
  assert.equal(tools.kind, 'tool', 'consecutive tool items merge into one strip')
  assert.equal(tools.count, 2)
  assert.match(tools.detail ?? '', /query_cohort/)
  assert.equal((entries[4] as { text: string }).text, '正在汇总结果。')
  assert.equal(entries[5].kind, 'result')
  const failure = entries[6]
  assert.equal(failure.kind, 'failure')
  assert.equal(failure.text, '运行失败，可重试。', 'the failure headline is a human sentence')
  assert.equal(failure.errorCode, 'E_DVP')
  assert.equal(failure.detail, 'E_DVP: 内部堆栈')
})

test('CR-01: the real projection shape (JSON.stringify({goal})) never leaks raw JSON into the user bubble', () => {
  const entries = chatStream([
    { seq: 1, kind: 'input', text: JSON.stringify({ goal: '对 SVELTE-217-202 建立独立 ALS，逻辑留白。' }) },
    { seq: 2, kind: 'input', text: JSON.stringify({ model: 'm1', options: ['a'] }) },
    { seq: 3, kind: 'input', text: '这不是 JSON 的纯文本目标（projectId=p1）' },
    { seq: 4, kind: 'input', text: '{not valid json' },
  ], 'zh-CN')
  assert.match(entries[0].text, /建立独立 ALS/)
  assert.equal(entries[0].text.includes('{"goal"'), false, 'no raw JSON in the bubble')
  assert.equal(entries[1].text, '已提交任务', 'an object without a readable task field shows the neutral bubble')
  assert.equal(entries[1].text.includes('model'), false)
  assert.match(entries[2].text, /这不是 JSON 的纯文本目标/)
  assert.equal(entries[2].text.includes('projectId'), false)
  assert.equal(entries[3].text, '{not valid json', 'unparseable text falls back to plain text')
})

test('CR-06: status reason text moves into a closed technical-details block', () => {
  const entries = chatStream([
    { seq: 1, kind: 'status', status: 'RUNNING', text: 'DISPATCH_STALLED: 内部原因码' },
  ], 'zh-CN')
  assert.equal(entries[0].kind, 'divider')
  assert.equal(entries[0].text, '运行中')
  assert.equal(entries[0].detail, 'DISPATCH_STALLED: 内部原因码')
  assert.match(viewSource, /ec-wb-chat-tech"[\s\S]{0,200}<pre>\{entry\.detail\}/, 'the divider reason renders inside details')
})

test('chatStream: unknown status codes humanize, artifacts show name/size, long assistant text folds', () => {
  assert.equal(conversationStatusText('WEIRD_STATE', 'zh-CN'), '运行状态更新')
  assert.equal(conversationStatusText(undefined, 'zh-CN'), '运行状态更新')
  const entries = chatStream([
    { seq: 1, kind: 'artifact', artifact: { name: 'als.xlsx', bytes: 20480, digest: 'sha256:abc', state: 'CANDIDATE' } },
    { seq: 2, kind: 'activity', status: 'reasoning', text: '长'.repeat(500) },
  ], 'zh-CN')
  assert.equal(entries[0].kind, 'artifact')
  assert.equal(entries[0].text.includes('als.xlsx'), true)
  assert.equal(entries[0].text.includes('sha256'), false, 'digest does not render')
  assert.equal(entries[0].candidate, true, 'candidate stays labeled as candidate')
  assert.equal(entries[1].kind, 'assistant')
  assert.equal(entries[1].long, true, 'long assistant bubbles collapse by default')
})

test('the run overview defaults to a collapsed one-line summary without internal fields', () => {
  assert.match(overviewSource, /useState\(false\)/, 'expanded defaults to false')
  assert.match(overviewSource, /goalTaskSummary\(input\.goal\)/, 'the summary comes from the shared extractor')
  assert.match(overviewSource, /!expanded\s*\?\s*\(/, 'collapsed renders only the summary line')
  assert.match(overviewSource, /data-testid="run-overview-summary"/)
  assert.match(overviewSource, /tabIndex=\{0\}/, 'the panel is keyboard-scrollable (CR-02)')
  assert.match(overviewSource, /aria-label=\{t\('panel\.runOverview\.title', locale\)\}/)
  assert.match(overviewSource, /data-testid="run-overview-toggle"/)
  assert.equal(overviewSource.includes('aria-labelledby'), false, 'a single accessible name, no conflict')
})

test('the work brief shows a two-line goal summary and expands on demand', () => {
  assert.match(briefSource, /goalTaskSummary\(work\.goal\)/)
  assert.match(briefSource, /ec-wb-brief-goal-summary/, 'the collapsed summary is clamped')
  // CR-07：clamp 规则真实存在（2 行）。
  assert.match(WORKBENCH_CSS, /\.ec-wb-brief-goal-summary \{[^}]*-webkit-line-clamp: 2/)
  assert.match(briefSource, /t\('brief\.goalExpand', locale\)/)
  assert.match(briefSource, /t\('brief\.goalCollapse', locale\)/)
  assert.match(briefSource, /useState\(false\)/)
})

test('CR-05: the collapsed overview shows a neutral placeholder when the task segment is empty', () => {
  assert.match(overviewSource, /goalTaskSummary\(input\.goal\)/)
  assert.match(overviewSource, /t\('goal\.taskMissing', locale\)/, 'no whole-goal fallback on the first screen')
})

test('the run view drops internal badges and keeps the neutral run-record label', () => {
  assert.match(viewSource, /t\('runConversation\.neutralBadge'/)
  assert.equal(viewSource.includes('projectedBadge'), false, 'the「运行投影」badge is gone')
  assert.equal(viewSource.includes('projectedHint'), false, 'the projection hint paragraph is gone')
  assert.equal(viewSource.includes("'runConversation.readOnly'"), false, 'the read-only badge is gone')
})

test('QA-01: the failure technical-details block is closed by default — codes only after explicit expand', () => {
  // <details> 不带 open 属性：errorCode / 内部原文只在用户显式展开后可见。
  assert.match(viewSource, /<details className="ec-wb-chat-tech">/)
  assert.equal(/<details[^>]*\bopen\b/.test(viewSource), false, 'technical details never render open')
  assert.match(viewSource, /<details className="ec-wb-chat-tech">[\s\S]{0,300}entry\.errorCode/, 'errorCode lives inside the collapsed details')
  assert.equal(/<summary>[^<]*errorCode/.test(viewSource), false, 'the visible summary never shows an error code')
})

test('QA-02: review failures render inline alerts — window.alert is banned from client sources', () => {
  const page = read('../src/client/WorkbenchPage.tsx')
  for (const file of ['WorkbenchPage.tsx', 'run-conversation-view.tsx', 'plan-reassign-panel.tsx', 'work-collab-panel.tsx', 'run-overview-panel.tsx', 'work-brief.tsx']) {
    assert.equal(read('../src/client/' + file).includes('window.alert'), false, `${file} must not use window.alert`)
  }
  assert.match(page, /data-testid="settings-review-error"/, 'the knowledge-review failure is an inline alert')
  assert.match(page, /role="alert"/, 'the inline failure is announced to assistive tech')
  assert.match(page, /<details>[\s\S]{0,200}<pre>\{reviewError\}/, 'the raw message stays behind a collapsed details block')
})

test('QA-03: the reassign role input is length-capped', () => {
  const reassign = read('../src/client/plan-reassign-panel.tsx')
  assert.match(reassign, /maxLength=\{200\}/, 'the role input cannot overflow the rail with a giant value')
})

test('the rail is closed by default at every width and the toggle stays reachable', () => {
  const css = WORKBENCH_CSS
  assert.match(css, /\.ec-wb \.ec-wb-console-body\[data-desk-rail="closed"\] \{ grid-template-columns: minmax\(0, 1fr\)/)
  assert.match(css, /\.ec-wb-console-body\[data-desk-rail="closed"\] \.ec-wb-console-rail \{ display: none/)
  // The toggle is no longer hidden by an unconditional display:none anywhere.
  assert.equal(/\n\.ec-wb button\.ec-wb-rail-toggle \{ display: none/.test(css), false)
  const page = read('../src/client/WorkbenchPage.tsx')
  assert.match(page, /data-testid="console-retry"/, 'failed runs get a first-screen retry')
  // CR-02：重试仅 FAILED/CANCELLED（服务端只允许这两种）；UNKNOWN 给显性 reconcile 入口。
  assert.match(page, /state === 'FAILED' \|\| state === 'CANCELLED'\s*\?[\s\S]{0,300}data-testid="console-retry"/)
  assert.match(page, /state === 'UNKNOWN'\s*\?[\s\S]{0,300}data-testid="console-reconcile"/)
  assert.match(page, /onRetry=\{state === 'FAILED' \?/, 'the stream-end retry is offered only for FAILED')
  assert.match(page, /data-testid="console-stop"/, 'running runs keep stop reachable outside the ⋯ menu')
  assert.match(page, /data-testid="console-view-results"/)
  assert.match(page, /t\('console\.noRunHint'\)/)
})

test('CR-03: run-control failures are visible in the header, not only inside the collapsed rail', () => {
  const page = read('../src/client/WorkbenchPage.tsx')
  assert.match(page, /<p className="ec-wb-error-text" role="alert" data-testid="console-control-error">/, 'retry/stop failures render inline')
  assert.match(page, /data-testid="console-control-notice"/)
  // The rail-only copies are gone: the header is the single render seat for control.error/notice.
  assert.equal((page.match(/control\.error \? <p className="ec-wb-error-text"/g) ?? []).length, 1)
})

test('CR-01: very short viewports lower the thread floor instead of overflowing', () => {
  assert.match(WORKBENCH_CSS, /@media \(max-height: 400px\) \{[\s\S]*?min-height: 160px/)
})

test('fix1: reasoning bubbles never leak local absolute paths (real projection shape)', () => {
  const BS = String.fromCharCode(92)
  const entries = chatStream([
    { seq: 1, kind: 'activity', status: 'reasoning', text: '执行时读取 D:' + BS + 'project' + BS + 'company' + BS + 'ec-clinical-dsh' + BS + '.runtime' + BS + 'plan.json 后继续' },
    { seq: 2, kind: 'activity', status: 'tool-call', text: 'python D:/company/ec-clinical-dsh/scripts/run.py --x=1' },
    { seq: 3, kind: 'activity', status: 'text', text: '接口文档见 http://example.com/a/b?x=1，代码 const x = a?b:c' },
    { seq: 4, kind: 'failure', text: 'E_X: D:' + BS + 'tmp' + BS + 'k.json missing', errorCode: 'E_X' },
  ], 'zh-CN')
  const reasoning = entries[0]
  assert.equal(reasoning.kind, 'assistant')
  assert.equal(reasoning.text.includes('D:'), false, 'no drive letter survives in the bubble')
  assert.equal(reasoning.text.includes('ec-clinical-dsh'), false, 'no workspace path segment survives')
  assert.match(reasoning.text, /工作区内路径/)
  const tool = entries[1]
  assert.equal(tool.kind, 'tool')
  assert.equal((tool.detail ?? '').includes('ec-clinical-dsh'), false, 'tool detail is redacted too')
  const plain = entries[2]
  assert.match(plain.text, /http:\/\/example\.com\/a\/b/, 'URLs survive')
  assert.match(plain.text, /const x = a\?b:c/, 'ordinary code survives')
  const failure = entries[3]
  assert.equal((failure.detail ?? '').includes('D:'), false, 'failure technical detail is redacted')
})

test('fix1: redactLocalPaths keeps non-path text intact', () => {
  const BS = String.fromCharCode(92)
  assert.equal(redactLocalPaths('C:' + BS + 'a' + BS + 'b.txt', 'zh-CN'), '工作区内路径')
  assert.equal(redactLocalPaths('纯文本没有路径', 'zh-CN'), '纯文本没有路径')
  assert.equal(redactLocalPaths('比值 a:b 与 a/b 不是盘符路径', 'zh-CN'), '比值 a:b 与 a/b 不是盘符路径')
  assert.equal(redactLocalPaths('https://example.com/x/y?z=1', 'zh-CN'), 'https://example.com/x/y?z=1')
})

test('fix2: work-brief event reasons collapse internal error text behind 技术详情', () => {
  const raw = 'WORKER_LAUNCH_NOT_STARTED:WORKER_ARTIFACT_MISMATCH:ec-platform-knowledge: plan=cf091b8e installed=b253be3d'
  const hint = briefEventReason(raw, 'zh-CN')
  assert.equal(hint.text, '运行启动失败：工作区插件工件校验不一致。', 'one human sentence on the first screen')
  assert.equal(hint.technical, raw, 'the raw error stays available collapsed')
  assert.equal(briefEventReason('WORKER_LAUNCH_NOT_STARTED:x', 'zh-CN').text, '运行启动失败：执行器未能启动工作进程。')
  assert.equal(briefEventReason('E_TIMEOUT', 'zh-CN').text, '运行失败：具体原因见技术详情。', 'generic fallback for unmapped codes')
  assert.deepEqual(briefEventReason('已派发执行', 'zh-CN'), { text: '已派发执行' }, 'plain reasons render as-is')
  assert.equal(briefEventReason(undefined, 'zh-CN').text, '')
  const plain = briefEventReason('run at D:' + String.fromCharCode(92) + 'tmp' + String.fromCharCode(92) + 'w', 'zh-CN')
  assert.equal(plain.text.includes('D:'), false, 'visible plain reasons are path-redacted too')
  assert.equal(plain.technical, undefined, 'plain reasons need no technical block')
  const launch = briefEventReason('E_LAUNCH: run at D:' + String.fromCharCode(92) + 'tmp' + String.fromCharCode(92) + 'w', 'zh-CN')
  assert.equal(launch.technical?.includes('D:'), false, 'paths are redacted inside technical details')
})

test('fix2 source contract: the activity row renders the human reason plus a closed details block', () => {
  const brief = read('../src/client/work-brief.tsx')
  assert.match(brief, /briefEventReason\(item\.event\?\.reason, locale\)/)
  assert.match(brief, /<details className="ec-wb-chat-tech">[\s\S]{0,160}<pre>\{reason\.technical\}/, 'collapsed by default')
  assert.equal(/<details[^>]*open/.test(brief), false, 'details never render open')
})

test('the new copy keys exist in BOTH locales', () => {
  const keys: CopyKey[] = [
    'runConversation.neutralBadge', 'runConversation.submitted', 'runConversation.toolStrip',
    'runConversation.stepDivider', 'runConversation.statusUpdate', 'runConversation.failureSentence',
    'runConversation.technicalDetails', 'runConversation.showMore', 'runConversation.showLess',
    'runConversation.continueHint', 'runConversation.retryRun',
    'runConversation.status.running', 'runConversation.status.queued', 'runConversation.status.starting',
    'runConversation.status.succeeded', 'runConversation.status.completed', 'runConversation.status.failed',
    'runConversation.status.cancelled', 'runConversation.status.unknown', 'runConversation.status.not-started',
    'panel.runOverview.expand', 'panel.runOverview.collapse',
    'brief.goalExpand', 'brief.goalCollapse',
    'console.noRunHint', 'console.viewResults',
    'goal.taskMissing', 'action.confirmStopped',
    'redact.workspacePath', 'brief.failureArtifactMismatch', 'brief.failureLaunch', 'brief.failureGeneric',
  ]
  for (const key of keys) {
    const zh = t(key, 'zh-CN')
    const en = t(key, 'en-US')
    assert.notEqual(zh, key, `${key} missing in zh-CN`)
    assert.notEqual(en, key, `${key} missing in en-US`)
    assert.notEqual(zh, en, `${key} should be localized`)
  }
})
