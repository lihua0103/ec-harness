import io

# ---- work-console-auto-link.test.ts ----
p = 'tests/work-console-auto-link.test.ts'
s = io.open(p, encoding='utf-8').read()

old = "const run = (runId: string, state?: string, options: { stepId?: string; createdAt?: string } = {}): AutoLinkRunSummary => ({"
new = "const run = (runId: string, state?: string, options: { stepId?: string; createdAt?: string; sessionId?: string } = {}): AutoLinkRunSummary => ({"
assert old in s, 'run helper'
s = s.replace(old, new)

old = "  ...(options.createdAt !== undefined ? { createdAt: options.createdAt } : {}),\n});"
new = "  ...(options.createdAt !== undefined ? { createdAt: options.createdAt } : {}),\n  ...(options.sessionId !== undefined ? { sessionId: options.sessionId } : {}),\n});"
assert old in s, 'run helper body'
s = s.replace(old, new, 1)

old = "  assert.equal(pickMainRunId([run('fs-old', 'FAILED', { createdAt: '2026-12-22T09:00:00Z' }), run('fs-new', 'SUCCEEDED', { createdAt: '2026-12-22T12:00:00Z' })]), 'fs-new');\n  assert.equal(pickMainRunId([]), null);"
new = """  assert.equal(pickMainRunId([run('fs-old', 'FAILED', { createdAt: '2026-12-22T09:00:00Z' }), run('fs-new', 'SUCCEEDED', { createdAt: '2026-12-22T12:00:00Z' })]), 'fs-new');
  // 无 formation 身份（或 lead 不在显示页）时，绑定会话对应的 run 优先于更新的失败子运行。
  const bound = [
    run('fs-43013', 'FAILED', { stepId: 'integrate', createdAt: '2026-12-22T12:00:00Z' }),
    run('fs-cfdd0', 'SUCCEEDED', { sessionId: 'session-f943b300', createdAt: '2026-12-22T09:00:00Z' }),
  ];
  assert.equal(pickMainRunId(bound, { preferredSessionId: 'session-f943b300' }), 'fs-cfdd0');
  assert.equal(pickAutoLinkRunId(bound, null, false, 'session-f943b300'), 'fs-cfdd0');
  assert.equal(pickMainRunId([]), null);"""
assert old in s, 'pickMainRunId test'
s = s.replace(old, new)

old = "  assert.match(briefSource, /api\.workRuns\(workId, \{ offset: 0, limit: 20 \}/)"
new = "  assert.match(briefSource, /api\.workRuns\(workId, \{ offset: 0, limit: 100 \}/)"
assert old in s, 'brief limit'
s = s.replace(old, new)

old = "  assert.match(pageSource, /const decision = decideInitialRun\(\{ initialRunId, initialRunExplicit, runs \}\)/)"
new = """  assert.match(pageSource, /const decision = decideInitialRun\(\{ initialRunId, initialRunExplicit, runs: selectionRuns, preferredSessionId: workSessionId \}\)/)
  // 主运行/自动关联用更宽运行页（limit 100），并把绑定会话传作偏好；首屏显示仍按 runsLimit。
  assert.match(pageSource, /api\.workRuns\(workId, \{ offset: 0, limit: 100 \}\)\.catch\(\(\) => null\)/)
  assert.match(pageSource, /setSelectionRuns\(selection\?\.items \?\? page\.items\)/)
  assert.match(pageSource, /pickAutoLinkRunId\(selectionRuns, selectedRunId, consumed, workSessionId\)/)"""
assert old in s, 'decide contract'
s = s.replace(old, new)

old = "  assert.deepEqual(decideInitialRun({ initialRunId: undefined, runs: leadRuns }), { kind: 'none' });"
new = """  assert.deepEqual(decideInitialRun({ initialRunId: undefined, runs: leadRuns }), { kind: 'none' });
  // 绑定会话偏好：无 formation 身份时回落按 sessionId 匹配，不被更新的失败子运行抢占。
  const boundRuns = [
    run('fs-43013', 'FAILED', { createdAt: '2026-12-22T12:00:00Z' }),
    run('fs-cfdd0', 'SUCCEEDED', { sessionId: 'session-f943b300', createdAt: '2026-12-22T09:00:00Z' }),
  ];
  assert.deepEqual(
    decideInitialRun({ initialRunId: 'fs-43013', initialRunExplicit: false, runs: boundRuns, preferredSessionId: 'session-f943b300' }),
    { kind: 'fallback-main', runId: 'fs-cfdd0' },
  );"""
assert old in s, 'decide bound'
s = s.replace(old, new)
io.open(p, 'w', encoding='utf-8', newline='\n').write(s)
print('auto-link test OK')

# ---- work-index-restore-fixes.test.ts ----
p = 'tests/work-index-restore-fixes.test.ts'
s = io.open(p, encoding='utf-8').read()
old = "  assert.match(retain, /isSessionRetainRace\(errorDetail\(reason\)\)/)"
new = """  assert.match(retain, /isSessionRetainRace\(errorDetail\(reason\)\)/, '诊断日志区分 catalog-race 与 transient')
  assert.match(retain, /const terminalAccess = reason instanceof PlatformApiError/, '仅 401/403/404 立即失败')
  assert.match(retain, /if \(Date\.now\(\) >= deadline\) throw reason/, '其余失败重试到 20s 截止')
  assert.match(retain, /setTimeout\(resolve, 300\)/)"""
assert old in s, 'retain asserts'
s = s.replace(old, new)
old = "  assert.match(pageSource, /if \(sessionWorkId\) \{\s*\/\/[^\n]*\n\s*\/\/[^\n]*\n\s*try \{ await refreshSessionList\(\) \} catch/)"
new = """  assert.match(pageSource, /if \(sessionWorkId\) \{\s*\/\/[^\n]*\n\s*\/\/[^\n]*\n\s*try \{ await refreshSessionList\(\) \} catch/)
  assert.match(pageSource, /for \(let attempt = 0; attempt < 3 && !restored; attempt \+= 1\)/)
  assert.match(pageSource, /restored = await openWork\(sessionWorkId, \{ focusRunId, silent: true \}\)/)
  assert.match(pageSource, /const openWork = useCallback\(async \(workId: string, options\?: \{ focusRunId\?: string; silent\?: boolean \}\): Promise<boolean> =>/)
  assert.match(pageSource, /preserveRestore\.current = false; return false/)
  assert.match(pageSource, /console\.error\(`\[platform-workbench\] open work failed: \$\{errorDetail\(reason\)\}`\)/)"""
assert old in s, 'boot asserts'
s = s.replace(old, new)
io.open(p, 'w', encoding='utf-8', newline='\n').write(s)
print('restore test OK')

# ---- session-text-mask.test.ts ----
p = 'tests/session-text-mask.test.ts'
s = io.open(p, encoding='utf-8').read()
s = s.rstrip() + """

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
"""
io.open(p, 'w', encoding='utf-8', newline='\n').write(s)
print('mask test OK')
