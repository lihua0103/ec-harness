// M1-01：服务端范围。工具/插件请求只能收窄可信声明；越界一律拒绝，语料入口按前缀约束。
// L01 之后项目域/语料写入已收口：正向写入用受限合成抽象，项目域与语料改为存量读取断言。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { KnowledgeService, KnowledgeScopeBoundary } from '../lib/index.js';
import { withLegacyStore, legacyDraft, seedLegacyRecord, seedLegacyCorpus } from './fixtures/legacy-store.mjs';

const projectDraft = (projectId, knowledgeId) => legacyDraft({
  knowledgeId, scope: 'project', pluginId: 'p', projectId, orgId: 'org-a',
});

test('a scope declaration rejects escalation and project reads outside the declared set', () => {
  const root = mkdtempSync(join(tmpdir(), 'pk-scope-'));
  const path = join(root, 'knowledge.sqlite');
  // 项目域存量行：边界前写入的形态，验证读取侧的项目范围。
  withLegacyStore(path, (store) => {
    seedLegacyRecord(store, projectDraft('proj-a', 'scope.a'));
    seedLegacyRecord(store, projectDraft('proj-b', 'scope.b'));
  });
  const service = new KnowledgeService(path);
  try {
    const boundary = new KnowledgeScopeBoundary(service, {
      pluginId: 'p', orgId: 'org-a', projectIds: ['proj-a'], locale: 'zh-CN',
    });

    assert.equal(boundary.context({ projectId: 'proj-a' }).orgId, 'org-a');
    assert.equal(boundary.context({ projectId: 'proj-a' }).locale, 'zh-CN');
    const result = boundary.search({ projectId: 'proj-a' }, { states: ['CANDIDATE'], limit: 100 });
    assert.deepEqual(result.items.map((item) => item.knowledgeId), ['scope.a']);

    assert.throws(() => boundary.search({ projectId: 'proj-b' }), /KNOWLEDGE_PROJECT_OUT_OF_SCOPE/);
    assert.throws(() => boundary.search({ orgId: 'org-b' }), /KNOWLEDGE_SCOPE_ESCALATION/);
    assert.throws(() => boundary.search({ pluginId: 'q' }), /KNOWLEDGE_SCOPE_ESCALATION/);
    assert.throws(() => boundary.search({ region: 'eu' }), /KNOWLEDGE_SCOPE_ESCALATION/);
  } finally {
    service.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('corpus entry is constrained to declared prefixes and refuses to search everything by default', () => {
  const root = mkdtempSync(join(tmpdir(), 'pk-scope-corpus-'));
  const path = join(root, 'knowledge.sqlite');
  // 语料摄入入口已关闭：存量分片直接写入临时库，验证前缀约束仍然生效。
  withLegacyStore(path, (store) => {
    seedLegacyCorpus(store, 'docs/public.md', '# 公开\n\n平台文档语料包含知识快照说明。');
    seedLegacyCorpus(store, 'private/secret.md', '# 私有\n\n平台文档语料包含知识快照说明。');
  });
  const service = new KnowledgeService(path);
  try {
    assert.throws(() => service.ingestDocument('docs/new.md', '# 新增\n\n平台文档语料。'), /KNOWLEDGE_SAFE_ABSTRACT_REQUIRED/);
    const open = new KnowledgeScopeBoundary(service, { pluginId: 'p', allProjects: true });
    assert.throws(() => open.searchCorpus({ query: '平台文档语料' }), /KNOWLEDGE_CORPUS_SCOPE_REQUIRED/);

    const scoped = new KnowledgeScopeBoundary(service, { pluginId: 'p', allProjects: true, corpusDocPrefixes: ['docs/'] });
    const page = scoped.searchCorpus({ query: '平台文档语料' });
    assert.equal(page.total, 1);
    assert.equal(page.items[0].docPath, 'docs/public.md');
  } finally {
    service.close();
    rmSync(root, { recursive: true, force: true });
  }
});
