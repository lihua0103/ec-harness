/** SCN-05: 跨应用接力注册目录——部署配置文件承载登记的配置校验、文档解析与加载，
 *  非法 schema、重复登记、同应用内接力整体拒绝，文件读不到或解析失败按不可读拒绝。 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';
import { PlatformError } from '../src/registry.js';
import { decideRelay } from '../src/scenarios/relay-open.js';
import {
  loadRelayDirectorySource,
  parseRelayDirectory,
  RELAY_DIRECTORY_SCHEMA,
  validateRelayDirectoryConfig,
} from '../src/scenarios/relay-directory.js';

/** 一条跨应用接力登记：s-consult 场景下 ec.dvp → ec.doc。 */
const entry = (overrides?: Record<string, unknown>): Record<string, unknown> => ({
  scenarioId: 's-consult',
  fromAppId: 'ec.dvp',
  toAppId: 'ec.doc',
  openedBy: 'op-1',
  openedAt: '2026-12-10T00:00:00.000Z',
  ...overrides,
});

const directoryDoc = (entries: unknown[]): unknown => ({ schema: RELAY_DIRECTORY_SCHEMA, entries });

/** 在 $TEMP 下建一个临时目录写入内容，返回文件路径；调用方负责删除目录。 */
const writeTempFile = (dir: string, name: string, content: string): string => {
  const file = join(dir, name);
  writeFileSync(file, content);
  return file;
};

const codeOf = (action: () => void): string => {
  try {
    action();
  } catch (error) {
    assert.ok(error instanceof PlatformError);
    return error.code;
  }
  throw new Error('expected PlatformError');
};

const messageOf = (action: () => void): string => {
  try {
    action();
  } catch (error) {
    assert.ok(error instanceof PlatformError);
    return error.message;
  }
  throw new Error('expected PlatformError');
};

test('validateRelayDirectoryConfig：合法通过，非法形状、未知键、空 file 按键路径抛 PLATFORM_CONFIG_INVALID', () => {
  assert.deepEqual(validateRelayDirectoryConfig({ file: 'relays.json' }), { file: 'relays.json' });
  for (const bad of [undefined, null, 42, 'relays.json', []]) {
    assert.equal(codeOf(() => validateRelayDirectoryConfig(bad)), 'PLATFORM_CONFIG_INVALID');
    assert.equal(messageOf(() => validateRelayDirectoryConfig(bad)), 'relayDirectory');
  }
  assert.equal(
    messageOf(() => validateRelayDirectoryConfig({ file: 'a.json', url: 'b' })),
    'relayDirectory.url',
  );
  assert.equal(messageOf(() => validateRelayDirectoryConfig({ file: '' })), 'relayDirectory.file');
});

test('合法文件解析出登记：逐条累加、顺序保持，经 decideRelay 命中已登记的三元组', () => {
  const registrations = parseRelayDirectory(
    directoryDoc([entry(), entry({ fromAppId: 'ec.doc', toAppId: 'ec.dvp' })]),
  );
  assert.deepEqual(registrations, [
    {
      scenarioId: 's-consult',
      fromAppId: 'ec.dvp',
      toAppId: 'ec.doc',
      openedBy: 'op-1',
      openedAt: '2026-12-10T00:00:00.000Z',
    },
    {
      scenarioId: 's-consult',
      fromAppId: 'ec.doc',
      toAppId: 'ec.dvp',
      openedBy: 'op-1',
      openedAt: '2026-12-10T00:00:00.000Z',
    },
  ]);
  assert.deepEqual(decideRelay(registrations, {
    scenarioId: 's-consult',
    fromAppId: 'ec.dvp',
    toAppId: 'ec.doc',
    stepId: 'step-1',
  }), { ok: true, registration: registrations[0] });
  assert.deepEqual(parseRelayDirectory(directoryDoc([])), []);
});

test('schema 不符、entries 非数组、条目缺字段分别被拒，detail 带第几条与原因', () => {
  assert.equal(codeOf(() => parseRelayDirectory({ ...(directoryDoc([]) as object), schema: 'dsh.other/1' })), 'RELAY_DIRECTORY_INVALID');
  assert.equal(messageOf(() => parseRelayDirectory({ schema: RELAY_DIRECTORY_SCHEMA, entries: {} })), 'entries: 必须为数组');
  assert.equal(codeOf(() => parseRelayDirectory(null)), 'RELAY_DIRECTORY_INVALID');
  assert.equal(
    messageOf(() => parseRelayDirectory(directoryDoc([entry(), entry({ toAppId: 42 })]))),
    'entries[1].toAppId: 必须为字符串',
  );
});

test('重复登记、同应用内接力分别被拒，detail 指向冲突条目', () => {
  assert.equal(
    messageOf(() => parseRelayDirectory(directoryDoc([entry(), entry({ openedBy: 'op-2' })]))),
    'entries[1]: RELAY_ALREADY_REGISTERED: s-consult|ec.dvp|ec.doc',
  );
  assert.equal(
    messageOf(() => parseRelayDirectory(directoryDoc([entry({ toAppId: 'ec.dvp' })]))),
    'entries[0]: RELAY_NOT_CROSS_APP: s-consult',
  );
  assert.equal(
    codeOf(() => parseRelayDirectory(directoryDoc([entry({ openedBy: '' })]))),
    'RELAY_DIRECTORY_INVALID',
  );
});

test('loadRelayDirectorySource：合法文件给出登记与加载时刻，文件缺失、内容非 JSON 抛 RELAY_DIRECTORY_UNREADABLE', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-relay-directory-'));
  try {
    const good = writeTempFile(dir, 'relays.json', JSON.stringify(directoryDoc([entry()])));
    const source = loadRelayDirectorySource({ file: good });
    assert.deepEqual(source.registrations, [entry()]);
    assert.equal(Number.isFinite(Date.parse(source.loadedAt)), true);

    assert.equal(
      codeOf(() => loadRelayDirectorySource({ file: join(dir, 'missing.json') })),
      'RELAY_DIRECTORY_UNREADABLE',
    );
    const broken = writeTempFile(dir, 'broken.json', '{ not json');
    assert.equal(codeOf(() => loadRelayDirectorySource({ file: broken })), 'RELAY_DIRECTORY_UNREADABLE');

    const badSchema = writeTempFile(dir, 'bad-schema.json', JSON.stringify({ schema: 'dsh.other/1', entries: [] }));
    assert.equal(codeOf(() => loadRelayDirectorySource({ file: badSchema })), 'RELAY_DIRECTORY_INVALID');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('条目出现未知键即拒，指明键名，登记不生效', () => {
  assert.equal(
    messageOf(() => parseRelayDirectory(directoryDoc([entry({ enabled: false })]))),
    'entries[0].enabled: 未知键',
  );
  assert.equal(
    messageOf(() => parseRelayDirectory(directoryDoc([entry(), entry({ fromAppId: 'ec.doc', toAppId: 'ec.dvp', extra: 1 })]))),
    'entries[1].extra: 未知键',
  );
});

test('appId / scenarioId 格式不合法即拒，detail 指向字段', () => {
  assert.equal(
    messageOf(() => parseRelayDirectory(directoryDoc([entry({ fromAppId: '-bad' })]))),
    'entries[0].fromAppId: 标识符格式不合法',
  );
  assert.equal(
    messageOf(() => parseRelayDirectory(directoryDoc([entry({ toAppId: 'ec doc' })]))),
    'entries[0].toAppId: 标识符格式不合法',
  );
  assert.equal(
    messageOf(() => parseRelayDirectory(directoryDoc([entry({ scenarioId: '' })]))),
    'entries[0].scenarioId: 标识符格式不合法',
  );
});

test('validateRelayDirectoryConfig：纯空白 file 按配置非法拒绝', () => {
  assert.equal(messageOf(() => validateRelayDirectoryConfig({ file: '   ' })), 'relayDirectory.file');
  assert.equal(messageOf(() => validateRelayDirectoryConfig({ file: '\t\n' })), 'relayDirectory.file');
});

test('loadRelayDirectorySource：相对路径按 DSH_HOME 解析，不按进程 CWD', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-relay-home-'));
  const previous = process.env.DSH_HOME;
  try {
    writeTempFile(dir, 'relays.json', JSON.stringify(directoryDoc([entry()])));
    process.env.DSH_HOME = dir;
    const source = loadRelayDirectorySource({ file: 'relays.json' });
    assert.deepEqual(source.registrations, [entry()]);
  } finally {
    if (previous === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = previous;
    rmSync(dir, { recursive: true, force: true });
  }
});
