/** 全局停止布局回归（源码合同）：完整面板只挂「平台设置」页，每页 shell 只留激活时的
 *  紧凑横幅——否则 1280x720 下常驻面板把会话页 chat 挤没（.ec-wb-main-session 高度被吃掉）。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const read = (relative: string): string =>
  readFileSync(fileURLToPath(new URL(relative, import.meta.url)), 'utf8');

const pageSource = read('../src/client/WorkbenchPage.tsx');
const panelSource = read('../src/client/global-stop-panel.tsx');
const styleSource = read('../src/client/styles.ts');

const slice = (source: string, startAnchor: string, endAnchor: string): string => {
  const start = source.indexOf(startAnchor);
  assert.ok(start >= 0, `${startAnchor} exists`);
  const end = source.indexOf(endAnchor, start + startAnchor.length);
  return source.slice(start, end < 0 ? undefined : end);
};

test('GlobalStopPanel is mounted exactly once, inside the settings page', () => {
  const mounts = pageSource.match(/<GlobalStopPanel api=\{api\} \/>/g) ?? [];
  assert.equal(mounts.length, 1, 'the shell no longer mounts the panel on every page');
  const settings = slice(pageSource, 'function SettingsPage', 'const VIEW_TITLES');
  assert.ok(settings.includes('<GlobalStopPanel api={api} />'), 'the panel lives in SettingsPage');
});

test('both shell branches render the compact banner wired to selectPage(settings)', () => {
  const mounts = pageSource.match(/<GlobalStopBanner api=\{api\}/g) ?? [];
  assert.equal(mounts.length, 2, 'one banner in each shell branch (desk + plain)');
  const shell = slice(pageSource, 'const shell = (', '// A refresh restore that needs a server resolution');
  assert.match(shell, /onOpenSettings=\{\(\) => selectPage\('settings'\)\}/);
  assert.match(shell, /token=\{`\$\{page\}:/);
});

test('GlobalStopBanner is exported, silent when inactive or on read failure', () => {
  assert.match(panelSource, /export function GlobalStopBanner/, 'the banner export exists');
  const banner = slice(panelSource, 'export function GlobalStopBanner', 'export function GlobalStopPanel');
  assert.match(banner, /if \(!active\) return null/, 'inactive renders nothing');
  assert.match(banner, /\.catch\(\(\) => \{/, 'read failures stay silent');
});

test('the banner has its compact styles next to the error styles', () => {
  assert.match(styleSource, /\.ec-wb \.ec-wb-global-stop-banner \{[^}]*flex: none/, 'one-line height, not a card');
});
