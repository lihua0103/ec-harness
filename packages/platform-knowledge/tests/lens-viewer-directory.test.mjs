// KNW-10：验证镜头查看者名册测试——合法名册解析通过；schema/主体重复/角色/空授权/空名册各以
// KNOWLEDGE_LENS_VIEWER_DIRECTORY_INVALID 拒绝；有效期判定与过期名册解析器的显式过期报错；
// 解析器按 actorId 查到与查不到；名册文件加载成功与文件缺失直接抛。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  LENS_VIEWER_DIRECTORY_SCHEMA,
  lensViewerDirectoryIsExpired,
  lensViewerResolverOf,
  loadLensViewerDirectory,
  parseLensViewerDirectory,
} from '../src/lens/lens-viewer-directory.ts';

const validDirectory = () => ({
  schema: LENS_VIEWER_DIRECTORY_SCHEMA,
  generatedAt: '2026-01-01T00:00:00.000Z',
  validUntilDays: 30,
  viewers: [
    { subject: 'actor-alice', role: 'knowledge-engineer', caseAuthorizations: ['k-lens-1', 'k-lens-2'] },
    { subject: 'actor-bob', role: 'qc', caseAuthorizations: ['k-lens-3'] },
  ],
});

test('合法名册解析通过，返回的字段与输入一致', () => {
  const directory = parseLensViewerDirectory(validDirectory());
  assert.equal(directory.schema, LENS_VIEWER_DIRECTORY_SCHEMA);
  assert.equal(directory.generatedAt, '2026-01-01T00:00:00.000Z');
  assert.equal(directory.validUntilDays, 30);
  assert.deepEqual(directory.viewers, validDirectory().viewers);
});

test('schema 不匹配拒绝', () => {
  const raw = validDirectory();
  raw.schema = 'dsh.other/1';
  assert.throws(() => parseLensViewerDirectory(raw), /KNOWLEDGE_LENS_VIEWER_DIRECTORY_INVALID: schema/);
});

test('subject 重复拒绝', () => {
  const raw = validDirectory();
  raw.viewers[1].subject = 'actor-alice';
  assert.throws(() => parseLensViewerDirectory(raw), /KNOWLEDGE_LENS_VIEWER_DIRECTORY_INVALID: viewers\[1\]\.subject 重复/);
});

test('role 不在镜头角色名单拒绝', () => {
  const raw = validDirectory();
  raw.viewers[0].role = 'admin';
  assert.throws(() => parseLensViewerDirectory(raw), /KNOWLEDGE_LENS_VIEWER_DIRECTORY_INVALID: viewers\[0\]\.role/);
});

test('caseAuthorizations 为空数组拒绝', () => {
  const raw = validDirectory();
  raw.viewers[0].caseAuthorizations = [];
  assert.throws(() => parseLensViewerDirectory(raw), /KNOWLEDGE_LENS_VIEWER_DIRECTORY_INVALID: viewers\[0\]\.caseAuthorizations/);
});

test('viewers 为空数组拒绝', () => {
  const raw = validDirectory();
  raw.viewers = [];
  assert.throws(() => parseLensViewerDirectory(raw), /KNOWLEDGE_LENS_VIEWER_DIRECTORY_INVALID: viewers/);
});

test('有效期内未过期', () => {
  const directory = parseLensViewerDirectory({ ...validDirectory(), generatedAt: new Date().toISOString() });
  assert.equal(lensViewerDirectoryIsExpired(directory), false);
});

test('超过 generatedAt + validUntilDays 即过期', () => {
  const directory = parseLensViewerDirectory(validDirectory());
  assert.equal(lensViewerDirectoryIsExpired(directory, Date.parse('2026-01-31T00:00:00.000Z')), false);
  assert.equal(lensViewerDirectoryIsExpired(directory, Date.parse('2026-01-31T00:00:00.000Z') + 1), true);
});

test('解析器按 actorId 查到并返回角色与本案授权', () => {
  const resolve = lensViewerResolverOf(parseLensViewerDirectory({ ...validDirectory(), generatedAt: new Date().toISOString() }));
  const entry = resolve({ actorId: 'actor-alice', kind: 'operator', orgId: 'acme' });
  assert.deepEqual(entry, { role: 'knowledge-engineer', caseAuthorizations: ['k-lens-1', 'k-lens-2'] });
});

test('解析器对未登记主体返回 undefined', () => {
  const resolve = lensViewerResolverOf(parseLensViewerDirectory({ ...validDirectory(), generatedAt: new Date().toISOString() }));
  assert.equal(resolve({ actorId: 'actor-nobody', kind: 'agent' }), undefined);
});

test('过期名册的解析器显式抛 KNOWLEDGE_LENS_VIEWER_DIRECTORY_EXPIRED', () => {
  const resolve = lensViewerResolverOf(parseLensViewerDirectory(validDirectory()), () => Date.parse('2026-03-01T00:00:00.000Z'));
  assert.throws(() => resolve({ actorId: 'actor-alice' }), /KNOWLEDGE_LENS_VIEWER_DIRECTORY_EXPIRED/);
});

test('名册文件加载成功', () => {
  const root = mkdtempSync(join(tmpdir(), 'pk-lens-viewer-dir-'));
  try {
    const path = join(root, 'lens-viewers.json');
    writeFileSync(path, JSON.stringify(validDirectory()), 'utf8');
    const directory = loadLensViewerDirectory(path);
    assert.equal(directory.viewers.length, 2);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('名册文件缺失直接抛（启动失败关闭，不吞错）', () => {
  const root = mkdtempSync(join(tmpdir(), 'pk-lens-viewer-dir-'));
  try {
    assert.throws(() => loadLensViewerDirectory(join(root, 'missing.json')), /ENOENT/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
