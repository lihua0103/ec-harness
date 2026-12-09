/** 「设为默认」前端消息合同：宿主同步失败时，面板必须显示宿主给的真实原因（例如目录 provider
 *  不在宿主已注册路由中，并列出已注册键），而不是笼统报「已保存」；发生 provider 自愈时必须
 *  说明实际写入的 provider/model。这些锚与真实宿主 UI 验收互补，不替代它。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const pageSource = readFileSync(fileURLToPath(new URL('../src/client/WorkbenchPage.tsx', import.meta.url)), 'utf8');

/** 只取 ModelDefaultPanel 函数体，避免其他面板的同名文案干扰断言。 */
function panelBody(): string {
  const start = pageSource.indexOf('function ModelDefaultPanel(');
  assert.ok(start >= 0, 'WorkbenchPage 应保留 ModelDefaultPanel');
  const end = pageSource.indexOf('\nfunction ', start + 1);
  assert.ok(end > start, 'ModelDefaultPanel 函数体应可定位');
  return pageSource.slice(start, end);
}

test('宿主未同步时面板显示宿主原因，而不是笼统「已保存」', () => {
  const body = panelBody();
  assert.match(body, /default\.synced|default\.synced\s*===\s*false|hostDefault\.synced/, '必须按 synced 分支展示');
  assert.match(body, /hostDefault\.reason/, '未同步时必须把宿主原因（含已注册 provider）显示出来');
  // 同步成功也不得吞掉纠正说明。
  assert.match(body, /hostDefault\.corrected/, '自愈时必须单独展示');
  assert.match(body, /hostDefault\.note/, '纠正说明（真实路由键）必须展示');
  assert.match(body, /hostDefault\.provider/, '自愈后应显示实际写入的 provider');
});

test('未同步分支不写死「已同步」的成功措辞', () => {
  const body = panelBody();
  // 旧实现用三元表达式，失败时只说「宿主默认未同步」，不含原因列表。
  const unsynced = body.slice(body.indexOf('!hostDefault.synced'), body.indexOf('} else if'));
  assert.ok(unsynced.length > 0, '应存在宿主未同步分支');
  assert.match(unsynced, /会话页仍可能显示别的模型|未同步/, '未同步时如实说明后果');
  assert.doesNotMatch(unsynced, /已同步到宿主（原生会话与执行端）/);
});
