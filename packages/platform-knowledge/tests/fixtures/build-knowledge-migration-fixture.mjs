// 合成知识库夹具生成器（D17 迁移工具自测用）：只含测试正文，不含任何真实临床内容。
// 生成目录内容：knowledge.sqlite（plugin 域 + project 域各一条 ACTIVE）+ migration-fixture.json（租户）。
// L01 之后服务写入只接受受限合成抽象（plugin 域）；本夹具模拟“边界之前已存在的存量库”，
// 因此直接写 KnowledgeStore 并标记 ACTIVE——迁移工具只读本地库、按摘要对账，不经服务写入路径。
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { KnowledgeStore } from '../../src/store.ts';

export const TENANT = { orgId: 'acme', region: 'eu' };

export const DRAFTS = [
  {
    context: { pluginId: 'demo' },
    draft: {
      knowledgeId: 'demo.plugin.k1', scope: 'plugin', pluginId: 'demo', kind: 'technical_method',
      title: '插件级固定方法', problemSignal: '信号A', cause: '原因A', method: '插件级方法正文',
      scenarios: ['schema'], edc: ['Rave'], topics: ['retrieval'], preconditions: ['前提A'],
      notApplicable: ['不适用A'], counterexamples: ['反例A'], sources: ['夹具'], claims: ['插件级 claim'],
    },
  },
  {
    context: { pluginId: 'demo', projectId: 'P-1' },
    draft: {
      knowledgeId: 'demo.project.k1', scope: 'project', pluginId: 'demo', projectId: 'P-1', kind: 'technical_method',
      title: '项目级固定方法', problemSignal: '信号B', cause: '原因B', method: '项目级方法正文',
      scenarios: ['listing'], edc: ['Rave'], topics: ['retrieval'], preconditions: ['前提B'],
      notApplicable: ['不适用B'], counterexamples: ['反例B'], sources: ['夹具'], claims: ['项目级 claim'],
    },
  },
];

/** 把合成存量记录写入给定 store 并置为 ACTIVE（夹具与中心库共用，保证正文 digest 一致）。 */
export function seed(store, drafts = DRAFTS) {
  const records = [];
  for (const entry of drafts) {
    const record = store.insert({ ...entry.draft, ...TENANT }, 0);
    store.setState(record.knowledgeId, record.revision, 'ACTIVE', { seeded: 'legacy-fixture' });
    records.push(store.get(record.knowledgeId, record.revision));
  }
  return records;
}

/** 生成合成夹具目录：knowledge.sqlite + migration-fixture.json（租户）。 */
export function buildFixture(dir, drafts = DRAFTS) {
  mkdirSync(dir, { recursive: true });
  const store = new KnowledgeStore(join(dir, 'knowledge.sqlite'));
  try {
    seed(store, drafts);
  } finally {
    store.close();
  }
  writeFileSync(join(dir, 'migration-fixture.json'), `${JSON.stringify(TENANT, null, 2)}\n`);
  return dir;
}
