/** 会话引用的源码合同：rc.3 的会话投影/对话装配只跟随保留了 conversation facet 的引用
 *  （upstream assembly.ts follow(retained) / ui-chat apply.ts retainedFacets?.conversation），
 *  工作台嵌入视图的 retainSession 丢了该 facet 时消息流为空白。此锚与真实宿主验收互补。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const clientSource = readFileSync(fileURLToPath(new URL('../src/client/index.ts', import.meta.url)), 'utf8');

const retainStart = clientSource.indexOf('const retainSession = ');
const retainEnd = clientSource.indexOf('\n  const releaseSession', retainStart);
const retainBody = clientSource.slice(retainStart, retainEnd);

test('retainSession retains the reference with the conversation facet (rc.3 follow window)', () => {
  assert.match(retainBody, /facets:\s*\{\s*conversation:\s*true\s*\}/, '嵌入会话视图必须声明 conversation facet，否则对话装配不跟随事件窗口');
});

test('the retain source tag stays platformWorkbench', () => {
  assert.match(retainBody, /source:\s*'platformWorkbench'/);
});
