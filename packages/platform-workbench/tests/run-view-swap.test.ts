/** F05–F07 的源码合同（与真实宿主验收互补，不替代它）：关闭/切换必须让在途请求失效，
 *  切换开始或失败必须撤回旧运行视图，实时事件与轮询必须同时带动问答刷新。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const pageSource = readFileSync(fileURLToPath(new URL('../src/client/WorkbenchPage.tsx', import.meta.url)), 'utf8');

const slice = (startAnchor: string, endAnchor: string): string => {
  const start = pageSource.indexOf(startAnchor);
  assert.ok(start >= 0, `${startAnchor} exists`);
  const end = pageSource.indexOf(endAnchor, start + startAnchor.length);
  return pageSource.slice(start, end < 0 ? undefined : end);
};

test('F05: returning to the conversation invalidates every in-flight run open', () => {
  const close = slice('const closeRunView = useCallback', 'const runViewLive');
  const bump = close.indexOf('swapSeqRef.current += 1');
  const clear = close.indexOf('setRunView(null)');
  assert.ok(bump >= 0, 'closeRunView bumps the swap sequence');
  assert.ok(clear >= 0 && bump < clear, 'the bump happens before the view is cleared');
  assert.match(close, /setViewBusy\(false\)/, 'a cancelled open cannot leave the busy state on');
});

test('F06: a run switch withdraws the previous run view at start and on failure', () => {
  const open = slice('const openRunView = useCallback', 'const closeRunView = useCallback');
  const withdrawals = open.match(/withdrawRunView\(\)/g) ?? [];
  assert.ok(withdrawals.length >= 2, 'withdrawn before the new view commits and in both failure paths');
  assert.match(open, /current\.runId !== run\.runId\) withdrawRunView\(\)/, 'switching to another run clears the old view immediately');
  const withdraw = slice('const withdrawRunView = useCallback', 'const openRunView = useCallback');
  assert.match(withdraw, /retainWorkSession\(workSessionId\)/, 'the way back re-retains the Work session');
  assert.match(withdraw, /adoptWorkReference\(reference\)/, 'the fresh Work reference is adopted in the same batch');
});

test('F07: live events and polling both re-read pending questions', () => {
  assert.match(
    pageSource,
    /refreshToken=\{interactionToken \+ token\}/,
    'the console InteractionPanel refreshes on SSE/poll ticks as well as explicit actions',
  );
  const detail = slice('function WorkDetail(', '\nfunction ');
  assert.match(detail, /setInteractionToken\(\(value\) => value \+ 1\)/, 'the detail page polls questions while its run is active');
  assert.match(detail, /CONSOLE_REFRESH_MS/, 'the detail-page poll shares the console interval');
});
