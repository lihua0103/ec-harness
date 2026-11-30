// L01 存量兼容夹具：直接把“边界之前已存在的”合成行写入 KnowledgeStore，用来验证
// 读侧仍然兼容（列表/隔离/处置/引用），而当前服务写入入口一律拒绝。
// 这些行只存在于测试生成的临时 sqlite 中，不是生产数据，也不经过待测服务写入路径。
import { randomUUID } from 'node:crypto';
import { KnowledgeStore } from '../../src/store.ts';
import { documentEntry } from '../../src/corpus.ts';

/** 打开同一临时库的 store 连接，回调结束后关闭（调用方随后可用 KnowledgeService 读同一文件）。 */
export const withLegacyStore = (path, fn) => {
  const store = new KnowledgeStore(path);
  try {
    return fn(store);
  } finally {
    store.close();
  }
};

/** 固定的旧格式（遗留）合成草稿；只用于生成存量行，不作为正向写入样例。 */
export const legacyDraft = (over = {}) => ({
  knowledgeId: 'legacy.synthetic',
  scope: 'plugin',
  pluginId: 'demo',
  kind: 'technical_method',
  title: '遗留合成方法',
  problemSignal: '遗留信号',
  cause: '遗留原因',
  method: '遗留方法正文',
  scenarios: [],
  edc: [],
  topics: ['legacy'],
  preconditions: ['遗留前提'],
  notApplicable: ['遗留下不适用'],
  counterexamples: ['遗留反例'],
  sources: ['遗留来源'],
  claims: ['遗留 claim'],
  ...over,
});

/** 写入一条存量记录；state 缺省 CANDIDATE，可指定 ACTIVE/CONFLICT/REVOKED。 */
export const seedLegacyRecord = (store, draft, state) => {
  const record = store.insert(draft, 0);
  if (state && state !== 'CANDIDATE') store.setState(record.knowledgeId, record.revision, state, { seeded: true });
  return store.get(record.knowledgeId, record.revision);
};

export const seedLegacyProjection = (store, over = {}) => {
  const value = {
    projectionKey: 'legacy-projection-key',
    pluginId: 'demo',
    eventId: 'run-legacy',
    contributor: 'platform-control',
    projectionVersion: '1',
    outcome: 'PENDING_ANALYSIS',
    detail: { seeded: true },
    createdAt: new Date().toISOString(),
    ...over,
  };
  store.recordProjection(value);
  return store.projection(value.projectionKey);
};

export const seedLegacyLearningCase = (store, over = {}) => {
  const now = new Date().toISOString();
  const record = {
    caseId: randomUUID(),
    orgId: 'acme',
    region: 'eu',
    pluginId: 'demo',
    projectId: 'P-1',
    sourceEvent: { eventId: 'run-legacy', contributor: 'platform-control', projectionVersion: '1', kind: 'run.failed', runId: 'run-legacy' },
    hypothesisKey: 'legacy-hypothesis',
    status: 'PENDING',
    createdAt: now,
    updatedAt: now,
    ...over,
  };
  store.learningCaseInsert(record);
  return store.learningCaseGet(record.caseId);
};

export const seedLegacyPersonalDraft = (store, over = {}) => {
  const input = {
    draftId: randomUUID(),
    orgId: 'acme',
    region: 'eu',
    owner: 'user:legacy',
    title: '遗留私人草稿',
    body: '遗留草稿正文',
    digest: '0'.repeat(64),
    ...over,
  };
  return store.personalDraftInsert(input);
};

export const seedLegacyCorpus = (store, docPath, text) => {
  const entry = documentEntry(docPath, text);
  return store.replaceDocChunks(docPath, entry.docDigest, entry.chunks);
};