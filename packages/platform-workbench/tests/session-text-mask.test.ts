/** 原生会话显示层脱敏（2026-12-22 复验修复）：Worker prompt 的 Run/Plan 哈希与本机绝对路径
 *  不得出现在原生会话首屏；纯函数掩码 + 容器挂载源码合同。 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { MASKED_HASH_TEXT, MASKED_PATH_TEXT, maskSessionText } from '../src/client/session-text-mask.js'

const here = fileURLToPath(new URL('.', import.meta.url))
const read = (relative: string): string => readFileSync(here + relative, 'utf8')

test('maskSessionText hides local absolute paths in both slash styles', () => {
  const BS = String.fromCharCode(92)
  const prompt = '请执行任务，工作目录 D:' + BS + 'project' + BS + 'company' + BS + 'ec-clinical-dsh' + BS + '.runtime，另见 C:/Users/x/y.json 完。'
  const masked = maskSessionText(prompt)
  assert.equal(masked.includes('D:' + BS), false)
  assert.equal(masked.includes('C:/Users'), false)
  assert.equal(masked.includes('ec-clinical-dsh'), false)
  assert.match(masked, new RegExp(MASKED_PATH_TEXT))
  assert.match(masked, /请执行任务/)
})

test('maskSessionText hides Run/Plan and keyed hex hashes', () => {
  const uuid = '1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d'
  const hex = 'cf091b8e2f4d4c1a9b7e8d3f6a2c5b1e'
  const prompt = `Run ${uuid} / Plan ${hex}\nrunId=${hex} digest: ${hex}`
  const masked = maskSessionText(prompt)
  assert.equal(masked.includes(uuid), false)
  assert.equal(masked.includes(hex), false)
  assert.equal(masked.includes('Run [已隐藏]'), true, 'Run hash masked')
  assert.equal(masked.includes('Plan [已隐藏]'), true, 'Plan hash masked')
  assert.equal(masked.includes('runId=[已隐藏]'), true, 'keyed runId masked')
  assert.equal(masked.includes('digest: [已隐藏]'), true, 'digest masked')
})

test('maskSessionText leaves normal prose, URLs and code untouched', () => {
  assert.equal(maskSessionText('已完成独立 ALS 生成，共 12 个表单。'), '已完成独立 ALS 生成，共 12 个表单。')
  assert.equal(maskSessionText('文档 https://example.com/a/b?x=1'), '文档 https://example.com/a/b?x=1')
  assert.equal(maskSessionText('const x = a?b:c'), 'const x = a?b:c')
  assert.equal(maskSessionText('比值 Run 与 Plan 不是哈希'), '比值 Run 与 Plan 不是哈希')
})

test('the native session thread mounts the display-layer mask (upstream renders the slot)', () => {
  const page = read('../src/client/WorkbenchPage.tsx')
  assert.match(page, /import \{ startSessionTextMask \} from '\.\/session-text-mask\.js'/)
  assert.match(page, /ref=\{threadRef\}[^>]*>/, 'the center thread carries the mask ref')
  assert.match(page, /return startSessionTextMask\(node\)/, 'the observer attaches to the thread container on view changes')
})

test('maskSessionText hides fs- Run/Plan ids, standalone fs- ids and bare drive leftovers', () => {
  const BS = String.fromCharCode(92)
  const runId = 'fs-cfdd0eaa730182538b9673c5d8ca3348'
  const prompt = `Run: ${runId}\nPlan: fs-43013abc-def\nrunId=${runId}\n目录 D:${BS} 残留\n裸见 ${runId} 结束`
  const masked = maskSessionText(prompt)
  assert.equal(masked.includes(runId), false)
  assert.equal(masked.includes('fs-43013abc-def'), false)
  assert.equal(masked.includes('D:' + BS), false, 'bare drive leftover is masked')
  assert.equal(masked.includes('D:'), false)
  assert.equal(masked.includes('Run: [已隐藏]'), true)
  assert.equal(masked.includes('runId=[已隐藏]'), true)
  assert.equal(masked.includes('裸见 [已隐藏] 结束'), true)
})
