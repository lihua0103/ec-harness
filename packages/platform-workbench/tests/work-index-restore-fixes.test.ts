/** 2026-12-22 重启实测两处高优修复：① 工作索引状态筛选默认走服务端；② F5 #/work/<id> 恢复的
 *  会话目录竞态重试（errorDetail 判定 + 刷新循环 + 启动预刷新）。 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { isSessionRetainRace } from '../src/client/session-run-association.js'

const here = fileURLToPath(new URL('.', import.meta.url))
const read = (relative: string): string => readFileSync(here + relative, 'utf8')
const indexSource = read('../src/client/use-work-index.ts')
const pageSource = read('../src/client/WorkbenchPage.tsx')

test('bug1: default active/archived state filters use the server query (not the 50-row bootstrap page)', async () => {
  const { workIndexServerMode } = await import('../src/client/use-work-index.js')
  const base = { query: '', projectId: '', appId: '', batch: '', workspaceId: '' }
  assert.equal(workIndexServerMode({ ...base, state: 'active' }), true, '默认 active 必须服务端按状态过滤')
  assert.equal(workIndexServerMode({ ...base, state: 'archived' }), true)
  assert.equal(workIndexServerMode({ ...base, state: 'all' }), false, '全部状态且无筛选才留在客户端路径')
  assert.equal(workIndexServerMode({ ...base, state: 'all', query: 'r14' }), true)
  assert.equal(workIndexServerMode({ ...base, state: 'all', projectId: 'p1' }), true)
  // 源码合同：server 模式由 workIndexServerMode 决定；queryWorks 携带服务端 state 过滤。
  assert.match(indexSource, /const serverNeeded = workIndexServerMode\(\{/)
  assert.match(indexSource, /if \(!serverNeeded\) return undefined/)
  assert.match(indexSource, /const serverMode = serverNeeded/)
  assert.match(indexSource, /\.\.\.\(serverState \? \{ state: serverState \} : \{\}\)/)
  assert.match(indexSource, /const serverState = filters\.state === 'active' \? 'ACTIVE' : filters\.state === 'archived' \? 'ARCHIVED' : undefined/)
})

test('bug2: retain race detection covers the host error shapes (raw detail, not humanized text)', () => {
  assert.equal(isSessionRetainRace('unknown session: 12ab'), true)
  assert.equal(isSessionRetainRace('SESSION_NOT_FOUND: session-f943b300 not found'), true)
  assert.equal(isSessionRetainRace('session/conflict: open in another directory'), true)
  assert.equal(isSessionRetainRace('no such session'), true)
  assert.equal(isSessionRetainRace('permission denied'), false)
  assert.equal(isSessionRetainRace(''), false)
  // 源码合同：重试判断走 errorDetail（errorText 已人话化），刷新循环到 20s 截止，无目录 ids 提前判死。
  const retainStart = pageSource.indexOf('const retainKnownSession = useCallback')
  const retainEnd = pageSource.indexOf('}, [retainSession, refreshSessionList])', retainStart)
  assert.ok(retainEnd > retainStart, 'retainKnownSession dep array found')
  const retain = pageSource.slice(retainStart, retainEnd)
  assert.match(retain, /isSessionRetainRace\(errorDetail\(reason\)\)/, '诊断日志区分 catalog-race 与 transient')
  assert.match(retain, /const terminalAccess = reason instanceof PlatformApiError/, '仅 401/403/404 立即失败')
  assert.match(retain, /if \(Date\.now\(\) >= deadline\) throw reason/, '其余失败重试到 20s 截止')
  assert.match(retain, /setTimeout\(resolve, 300\)/)
  assert.equal(retain.includes("errorText(reason).includes('unknown session')"), false, '旧的人话文本判定已移除')
  assert.equal(retain.includes('sessionList.getSnapshot().ids'), false, '不再用目录快照 ids 提前抛出')
  assert.match(retain, /await refreshSessionList\(\)/)
  assert.match(retain, /const deadline = Date\.now\(\) \+ 20000/)
  // 启动恢复在 openWork 前预刷新一次会话目录，并在失败时自动重试（最多 3 次）。
  assert.match(pageSource, /if \(sessionWorkId\) \{\s*\/\/[^\n]*\n\s*\/\/[^\n]*\n\s*try \{ await refreshSessionList\(\) \} catch/)
  assert.match(pageSource, /for \(let attempt = 0; attempt < 3 && !restored; attempt \+= 1\)/)
  assert.match(pageSource, /restored = await openWork\(sessionWorkId, \{ focusRunId, silent: true \}\)/)
  // openWork 返回 boolean 成功标志；未提交时清理 preserveRestore 避免 mirror 永久卡住。
  assert.match(pageSource, /const openWork = useCallback\(async \(workId: string, options\?: \{ focusRunId\?: string; silent\?: boolean \}\): Promise<boolean> =>/)
  assert.match(pageSource, /preserveRestore\.current = false; return false/)
  assert.match(pageSource, /console\.error\(`\[platform-workbench\] open work failed: \$\{redactLocalPaths\(errorDetail\(reason\)\)\}`\)/, '诊断日志经路径脱敏')
  // CR-03：retain 重试告警同样先脱敏再记录。
  assert.match(retain, /redactLocalPaths\(errorDetail\(reason\)\)/)
  // CR-02：终态恢复失败推进 gate epoch，启动恢复重试循环经 stillWaiting() 提前退出。
  const invIdx = pageSource.indexOf('const invalidateRestore = () => {')
  assert.ok(invIdx > 0, 'invalidateRestore exists')
  const invBlock = pageSource.slice(invIdx, invIdx + 420)
  assert.match(invBlock, /preserveRestore\.current = false/)
  assert.match(invBlock, /gateRef\.current\.begin\(\)/, 'terminal invalidation bumps the gate epoch')
})
