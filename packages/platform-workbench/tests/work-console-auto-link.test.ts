/** WorkConsole 自动关联主运行（2026-12-22 主控根因修复）：打开 Work 时无有效已选运行就自动
 *  打开「最合适的主运行」——active 里先 lead 后最新；全终态也必须选（lead 优先，否则最新），
 *  不再回落到空的 Work 原生会话；runs 空/已关联/用户已选 才返回 null。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { ACTIVE_RUN_STATES, decideInitialRun, pickAutoLinkRunId, pickMainRunId, type AutoLinkRunSummary } from '../src/client/work-console-auto-link.js';

const pageSource = readFileSync(fileURLToPath(new URL('../src/client/WorkbenchPage.tsx', import.meta.url)), 'utf8');
const briefSource = readFileSync(fileURLToPath(new URL('../src/client/work-brief.tsx', import.meta.url)), 'utf8');

const run = (runId: string, state?: string, options: { stepId?: string; createdAt?: string; sessionId?: string } = {}): AutoLinkRunSummary => ({
  runId,
  snapshot: { state },
  ...(options.stepId !== undefined ? { context: { formation: { stepId: options.stepId } } } : {}),
  ...(options.createdAt !== undefined ? { createdAt: options.createdAt } : {}),
  ...(options.sessionId !== undefined ? { sessionId: options.sessionId } : {}),
});

test('auto-link picks the lead run among active runs (lead 主工作流优先于 integrate 子运行)', () => {
  const runs = [
    run('fs-integ01', 'RUNNING', { stepId: 'integrate', createdAt: '2026-12-22T10:00:00Z' }),
    run('fs-lead001', 'RUNNING', { stepId: 'lead', createdAt: '2026-12-22T09:00:00Z' }),
  ];
  assert.equal(pickAutoLinkRunId(runs, null, false), 'fs-lead001');
});

test('auto-link picks the newest active run when no formation identity is exposed', () => {
  const runs = [
    run('fs-older01', 'RUNNING', { createdAt: '2026-12-22T09:00:00Z' }),
    run('fs-newer01', 'STARTING', { createdAt: '2026-12-22T11:00:00Z' }),
  ];
  assert.equal(pickAutoLinkRunId(runs, null, false), 'fs-newer01');
});

test('auto-link still selects a main run when every run is terminal (不再回落空会话)', () => {
  const terminalLead = [
    run('fs-integ02', 'SUCCEEDED', { stepId: 'integrate', createdAt: '2026-12-22T12:00:00Z' }),
    run('fs-lead002', 'FAILED', { stepId: 'lead', createdAt: '2026-12-22T11:00:00Z' }),
  ];
  assert.equal(pickAutoLinkRunId(terminalLead, null, false), 'fs-lead002', 'terminal lead wins over newer integrate');
  assert.equal(
    pickAutoLinkRunId([run('fs-old0001', 'SUCCEEDED', { createdAt: '2026-12-22T09:00:00Z' }), run('fs-old0002', 'FAILED', { createdAt: '2026-12-22T10:00:00Z' })], null, false),
    'fs-old0002',
    'without formation identity the newest terminal run is selected',
  );
});

test('auto-link picks the active run when nothing is selected yet (desk 打开即关联)', () => {
  assert.equal(pickAutoLinkRunId([run('fs-aaaa11', 'RUNNING', { createdAt: '2026-12-22T09:00:00Z' })], null, false), 'fs-aaaa11');
  assert.deepEqual(ACTIVE_RUN_STATES, ['QUEUED', 'STARTING', 'RUNNING']);
});

test('auto-link keeps a previous selection that is still in the list', () => {
  assert.equal(pickAutoLinkRunId([run('fs-aaaa11', 'RUNNING')], 'fs-aaaa11', false), null);
});

test('auto-link never fires after it was consumed (已关联/用户关闭/深链让位)', () => {
  assert.equal(pickAutoLinkRunId([run('fs-aaaa11', 'RUNNING')], null, true), null);
});

test('auto-link returns null only for an empty run list', () => {
  assert.equal(pickAutoLinkRunId([], null, false), null);
  assert.notEqual(pickAutoLinkRunId([run('fs-no-snap')], null, false), null, 'a run without snapshot still gets selected');
  assert.notEqual(pickAutoLinkRunId([run('fs-unknown1', 'UNKNOWN')], null, false), null);
});

test('pickMainRunId prefers the formation lead run and falls back to the newest run', () => {
  const runs = [
    run('fs-integ01', 'FAILED', { stepId: 'integrate', createdAt: '2026-12-22T12:00:00Z' }),
    run('fs-lead001', 'SUCCEEDED', { stepId: 'lead', createdAt: '2026-12-22T09:00:00Z' }),
  ];
  assert.equal(pickMainRunId(runs), 'fs-lead001');
  assert.equal(pickMainRunId([run('fs-old', 'FAILED', { createdAt: '2026-12-22T09:00:00Z' }), run('fs-new', 'SUCCEEDED', { createdAt: '2026-12-22T12:00:00Z' })]), 'fs-new');
  // 无 formation 身份（或 lead 不在显示页）时，绑定会话对应的 run 优先于更新的失败子运行。
  const bound = [
    run('fs-43013', 'FAILED', { stepId: 'integrate', createdAt: '2026-12-22T12:00:00Z' }),
    run('fs-cfdd0', 'SUCCEEDED', { sessionId: 'session-f943b300', createdAt: '2026-12-22T09:00:00Z' }),
  ];
  assert.equal(pickMainRunId(bound, { preferredSessionId: 'session-f943b300' }), 'fs-cfdd0');
  assert.equal(pickAutoLinkRunId(bound, null, false, 'session-f943b300'), 'fs-cfdd0');
  assert.equal(pickMainRunId([]), null);
});

test('entering the work session from a stale-run detail clears focusRunId so auto-link picks the lead run', () => {
  // 纯函数组合：详情无 ?run= 深链进入 → 控制台 initialRunId 为 undefined → auto-link 选 lead。
  const runs = [
    run('fs-43013', 'FAILED', { stepId: 'integrate', createdAt: '2026-12-22T12:00:00Z' }),
    run('fs-cfdd0', 'SUCCEEDED', { stepId: 'lead', createdAt: '2026-12-22T09:00:00Z' }),
  ];
  assert.equal(pickAutoLinkRunId(runs, null, false), 'fs-cfdd0');
  assert.equal(pickMainRunId(runs), 'fs-cfdd0');
  // 源码合同：进入工作会话无条件重置 focusRunId（不再 `if (focusRunId)` 保留旧深链）。
  assert.match(pageSource, /setFocusRunId\(focusRunId\)\n\s*setFocusRunExplicit\(focusRunId !== undefined\)\n\s*\} catch/)
  assert.equal(/if \(focusRunId\) setFocusRunId/.test(pageSource), false, 'stale ?run= is cleared when entering generically');
  // 工作详情默认选中主运行；明确的 ?run= 深链优先保留（显示页或宽候选页含该 run 即可）。
  assert.match(pageSource, /if \(initialRunId && \(page\.items\.some\(\(run\) => run\.runId === initialRunId\) \|\| candidates\.some\(\(run\) => run\.runId === initialRunId\)\)\) return initialRunId/)
  assert.match(pageSource, /return pickMainRunId\(candidates, \{ preferredSessionId: boundSessionRef\.current \}\) \?\? page\.items\[0\]\?\.runId \?\? null/)
  // 工作摘要的状态/最新活动也取主运行（宽候选页 + 绑定会话偏好）。
  assert.match(briefSource, /api\.workRuns\(workId, \{ offset: 0, limit: 100 \}/)
  assert.match(briefSource, /pickMainRunId\(page\.items, \{ preferredSessionId: preferred \}\)/)
});

test('clicking 我的工作 ends any in-flight restore and never re-claims 工作详情 for the works preview', () => {
  // selectPage 立即结束在途恢复（savedViewRef 清空 + restoring=false），随后 mirror 恢复写入。
  assert.match(pageSource, /savedViewRef\.current = null\n\s*setRestoring\(false\)\n\s*setPage\(next\)/)
  // 只有异步目标才进入恢复壳：键控页坐标（如 #/works）首帧同步应用。
  assert.match(pageSource, /Boolean\(saved\.sessionWorkId \|\| saved\.detailWorkId \|\| saved\.historySessionId\)/)
  // 预览摘要不再标「工作详情」——只有 detailWork 才用 desk.crumbDetail。
  assert.match(pageSource, /: detailWork\n\s*\? t\('desk\.crumbDetail'/)
  assert.equal(/detailWork \|\| \(options\.desk && page === 'works' && previewWork\)\n\s*\? t\('desk\.crumbDetail'/.test(pageSource), false, 'works preview must not render the detail crumb');
  // CR-01：page 由恢复坐标同步初始化（首帧即目标键控页），恢复壳只收敛坐标引用、不再 setPage。
  assert.match(pageSource, /const \[page, setPage\] = useState<WorkbenchView>\(\(\) => initialPageFromView\(savedViewRef\.current\)\)/)
  const bootIdx = pageSource.indexOf('const savedViewRef = useRef<PersistedView | null | undefined>(undefined)')
  const pageIdx = pageSource.indexOf('const [page, setPage] = useState<WorkbenchView>')
  assert.ok(bootIdx > 0 && bootIdx < pageIdx, 'boot coordinate is read before the page state initializer');
  const layoutIdx = pageSource.indexOf('if (restoring) return\n    savedViewRef.current = null')
  assert.ok(layoutIdx > 0, 'layout effect settles the coordinate ref without setPage');
  assert.match(pageSource, /if \(restoring \|\| preserveRestore\.current\) return/, 'mirror still waits for restoring shell on async targets');
});

test('the console wires the one-shot auto-link with deep-link and close-run guards', () => {
  assert.match(pageSource, /pickAutoLinkRunId\(selectionRuns, selectedRunId, consumed, workSessionId\)/, 'load 后经纯函数决策自动关联（宽运行页 + 绑定会话偏好）');
  assert.match(pageSource, /autoLinkedWorkRef\.current = workIdRef\.current/, 'closeRunView 记入用户主动关闭，轮询不再拉回');
  assert.match(pageSource, /const consumed = autoLinkedWorkRef\.current === workId \|\| openRunIdRef\.current !== null/, '深链 initialRunId 优先，openRunIdRef 已挂起则让位');
  assert.match(pageSource, /autoLinkedWorkRef\.current = workId\n\s+setSelectedRunId\(pick\)/, '自动关联只在右栏/顶栏选中主运行');
  assert.equal(pageSource.includes('void openRunView({ runId: pick })'), false, '自动关联不再用投影替换中心原生会话');
});

test('direction fix: the work-session center stays the native chat page; overview lives in the rail', () => {
  const centerStart = pageSource.indexOf('<div className="ec-wb-console-center">');
  const centerEnd = pageSource.indexOf('<aside className="ec-wb-console-rail"', centerStart);
  const center = pageSource.slice(centerStart, centerEnd);
  const railStart = pageSource.indexOf('<aside className="ec-wb-console-rail"');
  const rail = pageSource.slice(railStart, pageSource.indexOf('</aside>', railStart));
  assert.equal(center.includes('<RunOverviewPanel'), false, '运行总览不再挡在原生会话上方');
  assert.match(rail, /<RunOverviewPanel api=\{api\} workId=\{workId\} token=\{token\} \/>/, '运行总览移到右栏（默认收起一行摘要）');
  assert.match(center, /: children\}/, '默认渲染 Work 绑定会话的原生 chat（对话/轨迹 tabs + composer）');
  // 显式运行记录入口仍在右栏，运行状态/停止/重试在顶栏可达。
  assert.match(rail, /onClick=\{\(\) => \{ void openRunView\(run, \{ explicit: true \}\) \}\}/, '点击运行记录仍可显式查看投影（显式选择）');
  assert.match(pageSource, /data-testid="console-retry"/);
  assert.match(pageSource, /data-testid="console-stop"/);
  // auto-link 只设选中，不调用 openRunView（runMode 仅由显式 openRunView 设置）。
  const autoLinkStart = pageSource.indexOf('const consumed = autoLinkedWorkRef');
  const autoLink = pageSource.slice(autoLinkStart, autoLinkStart + 320);
  assert.equal(autoLink.includes('openRunView'), false, 'auto-link never switches the center to the projection');
});

test('CR-01: explicit console selection (run history / new run / continue) stays selected over the main-run fallback', () => {
  const leadRuns = [
    run('fs-43013', 'FAILED', { stepId: 'integrate', createdAt: '2026-12-22T12:00:00Z' }),
    run('fs-cfdd0', 'SUCCEEDED', { stepId: 'lead', createdAt: '2026-12-22T09:00:00Z' }),
  ];
  // 行为断言（纯函数）：显式点击非主运行 → open 所选 run（selectedRunId===所点 run，随后 runTargetReady 成立）。
  assert.deepEqual(decideInitialRun({ initialRunId: 'fs-43013', initialRunExplicit: true, runs: leadRuns }), { kind: 'open', runId: 'fs-43013' });
  assert.deepEqual(decideInitialRun({ initialRunId: 'fs-new0001', initialRunExplicit: true, runs: leadRuns }), { kind: 'open', runId: 'fs-new0001' });
  // 恢复坐标（非显式）的非主运行 → 回落 lead 主运行；主运行本身 → open；无 → none。
  assert.deepEqual(decideInitialRun({ initialRunId: 'fs-43013', initialRunExplicit: false, runs: leadRuns }), { kind: 'fallback-main', runId: 'fs-cfdd0' });
  assert.deepEqual(decideInitialRun({ initialRunId: 'fs-cfdd0', initialRunExplicit: false, runs: leadRuns }), { kind: 'open', runId: 'fs-cfdd0' });
  assert.deepEqual(decideInitialRun({ initialRunId: undefined, runs: leadRuns }), { kind: 'none' });
  // 绑定会话偏好：无 formation 身份时回落按 sessionId 匹配，不被更新的失败子运行抢占。
  const boundRuns = [
    run('fs-43013', 'FAILED', { createdAt: '2026-12-22T12:00:00Z' }),
    run('fs-cfdd0', 'SUCCEEDED', { sessionId: 'session-f943b300', createdAt: '2026-12-22T09:00:00Z' }),
  ];
  assert.deepEqual(
    decideInitialRun({ initialRunId: 'fs-43013', initialRunExplicit: false, runs: boundRuns, preferredSessionId: 'session-f943b300' }),
    { kind: 'fallback-main', runId: 'fs-cfdd0' },
  );
  // 源码合同：控制台显式动作显式标记=true 并回传父层；恢复/自动关联=false；回落时清 focusRunId。
  assert.match(pageSource, /onFocusRun\?\.\(run\.runId, options\?\.explicit === true\)/)
  assert.match(pageSource, /onClick=\{\(\) => \{ void openRunView\(run, \{ explicit: true \}\) \}\}/, '运行历史行点击是显式选择')
  assert.match(pageSource, /onClick=\{\(\) => \{ void openRunView\(activeRun, \{ explicit: true \}\) \}\}/, '查看运行记录是显式选择')
  assert.match(pageSource, /void openRunView\(\{ runId \}, \{ explicit: true \}\)/, '新建运行/续跑是显式选择')
  assert.match(pageSource, /void openRunView\(\{ runId: decision\.runId \}, \{ explicit: initialRunExplicit === true \}\)/)
  assert.match(pageSource, /const decision = decideInitialRun\(\{ initialRunId, initialRunExplicit, runs: selectionRuns, preferredSessionId: workSessionId \}\)/)
  // 主运行/自动关联用更宽运行页（limit 100），并把绑定会话传作偏好；首屏显示仍按 runsLimit。
  assert.match(pageSource, /api\.workRuns\(workId, \{ offset: 0, limit: 100 \}\)\.catch\(\(\) => null\)/)
  assert.match(pageSource, /setSelectionRuns\(selection\?\.items \?\? page\.items\)/)
  assert.match(pageSource, /pickAutoLinkRunId\(selectionRuns, selectedRunId, consumed, workSessionId\)/)
  // CR-02：回落主运行时清父层 focusRunId，mirror 不再把旧子运行写进 hash/sessionStorage。
  const fallbackIdx = pageSource.indexOf("if (decision.kind === 'fallback-main') {")
  assert.ok(fallbackIdx > 0, 'fallback branch exists')
  const fallbackBlock = pageSource.slice(fallbackIdx, fallbackIdx + 420)
  assert.match(fallbackBlock, /setSelectedRunId\(decision\.runId\)/)
  assert.match(fallbackBlock, /onFocusRun\?\.\(null, false\)/, 'the stale ?run= is cleared from the parent coordinate')
  // 父层 onFocusRun 同时更新 focusRunId 与 explicit 标记；closeRunView 复位 explicit=false。
  assert.match(pageSource, /onFocusRun=\{\(runId, explicit\) => \{ setFocusRunId\(runId \?\? undefined\); setFocusRunExplicit\(explicit === true\) \}\}/)
  assert.equal((pageSource.match(/onFocusRun\?\.\(null, false\)/g) ?? []).length >= 2, true, 'closeRunView/fallback reset explicit')
  // 初始 selectedRunId 不预置 initialRunId；等 runs 加载后由 decideInitialRun 决定。
  assert.match(pageSource, /const \[selectedRunId, setSelectedRunId\] = useState<string \| null>\(null\)/)
  assert.match(pageSource, /const \[runsLoaded, setRunsLoaded\] = useState\(false\)/)
});

test('F5 restore follows the hash coordinate and waits for the session catalog', () => {
  assert.match(pageSource, /if \(fromHash\) writePersistedView\(fromHash\)/, 'hash coordinate overwrites stale sessionStorage detail')
  assert.match(pageSource, /const saved = hashToView\(globalThis\.location\?\.hash \?\? ''\) \?\? savedViewRef\.current/, 'boot restore re-reads the live hash first')
  assert.match(pageSource, /const deadline = Date\.now\(\) \+ 20000/, 'cold-boot catalog race window widened')
});

test('CR-01/CR-04: main run lookup spans the wide candidate page; detail/brief pass the bound-session preference', () => {
  // CR-01：selectedRun / activeRun 先查 selectionRuns(limit100) 再回落显示页；load 保留判断含宽页。
  assert.match(pageSource, /const selectedRun = selectionRuns\.find\(\(run\) => run\.runId === selectedRunId\)[\s\S]{0,80}\?\? runs\.find\(\(run\) => run\.runId === selectedRunId\)/)
  assert.match(pageSource, /const activeRun = selectionRuns\.find\(\(run\) => ACTIVE_RUN_STATES\.includes\(String\(run\.snapshot\?\.state\)\)\)[\s\S]{0,160}\?\? runs\.find\(\(run\) => ACTIVE_RUN_STATES\.includes\(String\(run\.snapshot\?\.state\)\)\)/)
  assert.match(pageSource, /const keepItems = selection\?\.items \?\? page\.items/)
  assert.match(pageSource, /\|\| keepItems\.some\(\(run\) => run\.runId === previous\)/, '刷新后保留只在宽页里的主运行')
  // CR-04：WorkDetail 读宽候选页并把绑定会话传作主运行偏好。
  const detailIdx = pageSource.indexOf('function WorkDetail(')
  const detail = pageSource.slice(detailIdx, detailIdx + 9000)
  assert.match(detail, /api\.workRuns\(workId, \{ offset: 0, limit: 100 \}\)\.catch\(\(\) => null\)/)
  assert.match(detail, /pickMainRunId\(candidates, \{ preferredSessionId: boundSessionRef\.current \}\)/)
  assert.match(detail, /boundSessionRef\.current = context\?\.binding\?\.sessionId \?\? null/)
  // CR-01：WorkDetail 保存宽候选 selectionItems；selectedRun/activeRun 先查宽候选再回落显示页，
  // 因此 selectedRunId 在宽候选不在显示页时仍能解析出 selectedRun。
  assert.match(detail, /const \[selectionItems, setSelectionItems\] = useState<RunSummary\[\]>\(\[\]\)/)
  assert.match(detail, /setSelectionItems\(candidates\)/)
  assert.match(detail, /const selectedRun = selectionItems\.find\(\(run\) => run\.runId === selectedRunId\)[\s\S]{0,80}\?\? runs\.items\.find\(\(run\) => run\.runId === selectedRunId\)/)
  assert.match(detail, /const activeRun = selectionItems\.find\(\(run\) => \{[\s\S]{0,160}?\?\? runs\.items\.find\(\(run\) => \{/)
  // CR-02：恢复重试循环在 sleep 之前检查 stillWaiting，终态后不再多等一轮。
  assert.match(pageSource, /if \(!stillWaiting\(\)\) return\n\s*await new Promise\(\(resolve\) => \{ setTimeout\(resolve, 2500\) \}\)/)
  // CR-04：WorkBrief 读工作上下文取绑定会话偏好。
  assert.match(briefSource, /const preferred = context\?\.binding\?\.sessionId \?\? null/)
  assert.match(briefSource, /pickMainRunId\(page\.items, \{ preferredSessionId: preferred \}\)/)
  assert.match(briefSource, /Promise\.all\(\[\s*api\.workRuns\(workId, \{ offset: 0, limit: 100 \}, controller\.signal\),\s*contextRead,/)
});
