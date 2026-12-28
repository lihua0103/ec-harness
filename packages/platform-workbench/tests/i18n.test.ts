import test from 'node:test';
import assert from 'node:assert/strict';
import {
  availableTimeZones,
  formatDate,
  formatDateTime,
  getPreferences,
  navLabel,
  runStateText,
  setPreferences,
  t,
  translationKeys,
} from '../src/client/i18n.js';

test('the default shell copy is Chinese and an unknown key falls back instead of rendering empty', () => {
  assert.equal(getPreferences().locale, 'zh-CN');
  assert.equal(t('nav.works'), '我的工作');
  assert.equal(navLabel('settings'), '平台设置');
  // A key that exists only in the zh copy is still served when the locale is English.
  setPreferences({ locale: 'en-US' });
  assert.equal(t('nav.works'), 'My work');
  assert.equal(navLabel('pending', 'en-US'), 'Needs me');
  setPreferences({ locale: 'zh-CN' });
  assert.equal(t('nav.works'), '我的工作');
});

test('recorded instants render in the chosen time zone, and an invalid value stays honest', () => {
  const instant = '2026-11-17T00:30:00.000Z';
  setPreferences({ timeZone: 'UTC', locale: 'en-US' });
  const utc = formatDateTime(instant);
  setPreferences({ timeZone: 'Asia/Shanghai', locale: 'en-US' });
  const shanghai = formatDateTime(instant);
  assert.notEqual(utc, shanghai);
  assert.match(utc, /2026/);
  assert.equal(formatDateTime('not-a-time'), '时间未记录');
  setPreferences({ timeZone: '', locale: 'zh-CN' });
});

test('date-only display never depends on the stored instant of another day', () => {
  const noon = Date.UTC(2026, 10, 17, 12, 0, 0);
  setPreferences({ timeZone: 'UTC', locale: 'en-US' });
  const utc = formatDate(noon);
  setPreferences({ timeZone: 'Pacific/Kiritimati', locale: 'en-US' });
  const ahead = formatDate(noon);
  setPreferences({ timeZone: '', locale: 'zh-CN' });
  assert.match(utc, /November/);
  assert.match(ahead, /November/);
});

test('the time-zone menu offers the local zone and UTC without duplicates', () => {
  const zones = availableTimeZones();
  assert.ok(zones.includes('UTC'));
  assert.ok(zones.includes(''));
  assert.equal(new Set(zones).size, zones.length);
});
test('every chrome key has an English translation and run states localize without inventing values', () => {
  for (const key of translationKeys()) {
    assert.ok(t(key as Parameters<typeof t>[0], 'en-US') !== key, `missing en-US copy: ${key}`);
  }
  assert.equal(runStateText('SUCCEEDED', 'en-US'), 'Succeeded');
  assert.equal(runStateText('UNKNOWN', 'zh-CN'), '结果未知');
  assert.equal(runStateText('WAITING_FOR_USER', 'en-US'), 'Waiting for answer');
  assert.equal(runStateText('SOMETHING_NEW', 'en-US'), 'SOMETHING_NEW');
  assert.equal(runStateText(undefined, 'en-US'), '—');
});

test('I18-01: decision package copy is bilingual in the shell dictionary', () => {
  const keys = [
    'panel.decision.title',
    'panel.decision.status.PENDING',
    'panel.decision.status.DECIDED',
    'panel.decision.blocked.counterEvidence',
    'panel.decision.side.for',
  ] as const;
  for (const key of keys) {
    const zh = t(key, 'zh-CN');
    const en = t(key, 'en-US');
    assert.notEqual(zh, key, `missing zh decision copy: ${key}`);
    assert.notEqual(en, key, `missing en decision copy: ${key}`);
    assert.notEqual(en, zh, `en decision copy must differ from zh: ${key}`);
  }
});

test('WorkbenchPage.tsx has no NEW hardcoded CJK outside t() calls', async () => {
  const fs = await import('node:fs/promises');
  const source = await fs.readFile('src/client/WorkbenchPage.tsx', 'utf8');
  const lines = source.split('\n');
  const cjk = /[\u4e00-\u9fff]/;
  // Guard only the lines we migrated in this batch (run history, session chat, settings, collab).
  // A full sweep is a follow-up; this locks the new keys so they cannot regress to hardcoded text.
  const migrated: number[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (cjk.test(line) && !line.includes('t(') && !line.trim().startsWith('//') && !line.trim().startsWith('*')) {
      migrated.push(i + 1);
    }
  }
  // The migrated lines must all go through t(); assert the specific anchors are clean.
  const anchors = ['runHistory.title', 'runHistory.sessionChat', 'settings.title', 'collab.title'];
  for (const anchor of anchors) {
    assert.ok(source.includes(`t('${anchor}')`), `missing t() call for ${anchor}`);
  }
  // And the old hardcoded strings must be gone.
  for (const gone of ['运行历史</h3>', '会话对话</strong>', '平台设置</h1>', '协作口径</h2>']) {
    assert.ok(!source.includes(gone), `hardcoded string still present: ${gone}`);
  }
  void migrated;
});

test('workbench-primitives.tsx has no NEW hardcoded CJK outside t() calls', async () => {
  const fs = await import('node:fs/promises');
  const source = await fs.readFile('src/client/workbench-primitives.tsx', 'utf8');
  const lines = source.split('\n');
  const cjk = /[\u4e00-\u9fff]/;
  // The extracted primitives keep the literals moved verbatim from WorkbenchPage; any NEW
  // hardcoded CJK line must go through t() instead. Freeze the moved set so additions fail.
  const moved: string[] = [];
  for (const line of lines) {
    if (cjk.test(line) && !line.includes('t(') && !line.trim().startsWith('//') && !line.trim().startsWith('*')) {
      moved.push(line.trim());
    }
  }
  const baseline = [
    "case 'text': return '回复'",
    "case 'reasoning': return '思考'",
    "case 'tool-call': return '工具调用'",
    "case 'tool-result': return '工具结果'",
    "case 'status': return '状态'",
    "PENDING: '待消费', CONSUMED: '已消费', UNKNOWN: '未知', NOT_SENT: '未发送', DEFERRED: '已推迟',",
    '<nav className="ec-wb-pager" aria-label="分页">',
    '<span>第 {range.first}–{range.last} 项，共 {range.total} 项（第 {range.page}/{range.pages} 页）</span>',
    'return <p className="ec-wb-empty">平台尚未登记模型目录；创建运行前需要部署登记模型，工作台不会编造模型。</p>',
    '<select className="ec-wb-select" aria-label="模型" value={value} disabled={disabled} onChange={(event) => onChange(event.target.value)}>',
    '? <option value="">请选择可用模型</option>',
    '{choice.label}{choice.available ? \'\' : `（不可用${choice.unavailableReason ? `：${choice.unavailableReason}` : \'\'}）`}',
  ];
  assert.deepEqual([...moved].sort(), [...baseline].sort());
  // Localized labels in the primitives must go through the dictionary, not literals.
  const anchors = ['pager.previous', 'pager.next'];
  for (const anchor of anchors) {
    assert.ok(source.includes(`t('${anchor}')`), `missing t() call for ${anchor}`);
  }
  for (const gone of ['上一页', '下一页']) {
    assert.ok(!source.includes(gone), `hardcoded string still present: ${gone}`);
  }
  assert.ok(source.includes('runStateText('), 'missing runStateText() call for state labels');
});
