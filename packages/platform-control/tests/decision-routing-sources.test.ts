// 决定路由数据来源：覆盖岗位目录与项目目录的配置校验、文档解析、到期判定，
// routingInputOf 拼装与 qualifiedAssigneesOf 交集，并各用一例与 runtime 的
// buildDecisionPackage + resolveRoute / escalatePackage 对拍（有人 ok、无人升级、到期人工分派）。
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildDecisionPackage,
  escalatePackage,
  resolveRoute,
  type DecisionPackage,
} from '@ec-clinical/platform-runtime';
import { loadPostHolderSource, postDirectoryEntryOf, postDirectoryIsExpired, validatePostDirectoryConfig } from '../src/autonomy/post-directory.js';
import {
  loadProjectDirectorySource,
  parseProjectDirectory,
  platformOwnersOf,
  projectDirectoryIsExpired,
  projectMembersOf,
  projectOwnerOf,
  PROJECT_DIRECTORY_SCHEMA,
  validateProjectDirectoryConfig,
} from '../src/autonomy/project-directory.js';
import { qualifiedAssigneesOf, routingInputOf, type DecisionRoutingSources } from '../src/autonomy/routing-input.js';
import { PlatformError } from '../src/registry.js';

const T0 = '2026-06-01T00:00:00.000Z';
const at = (seconds: number): string => new Date(Date.parse(T0) + seconds * 1000).toISOString();
const FUTURE = at(30 * 24 * 3600);
const PAST = at(-3600);
const T0_MS = Date.parse(T0);

/** 过渡岗位映射文档：dm-lead 现任含 zed（不在项目成员里，用来钉住交集过滤），dm 现任只有 carol。 */
const postMappingDoc = (expiresAt: string): unknown => ({
  schema: 'dsh.post-mapping/1',
  transitional: true,
  expiresAt,
  source: 'deployment-config',
  posts: [
    { postId: 'clinical.dm-lead', holders: ['alice', 'bob', 'zed'] },
    { postId: 'clinical.dm', holders: ['carol'] },
  ],
});

/** 过渡项目目录文档：proj-1 负责人 rita 且 rita 在成员里（升级到 project-owner 有合格对象），proj-2 负责人 sam。 */
const projectDirectoryDoc = (expiresAt: string): unknown => ({
  schema: PROJECT_DIRECTORY_SCHEMA,
  transitional: true,
  expiresAt,
  source: 'deployment-config',
  platformOwners: ['patty', 'quinn'],
  projects: [
    { projectId: 'proj-1', owner: 'rita', members: ['alice', 'bob', 'rita'] },
    { projectId: 'proj-2', owner: 'sam', members: ['carol'] },
  ],
});

/** 经真实加载器（读文件 + 解析）装配两个过渡来源；文档读进内存后临时目录即可删除。 */
const loadSourcesFromFiles = (expiresAt: string): DecisionRoutingSources => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-decision-routing-sources-'));
  const postFile = join(dir, 'post-mapping.json');
  const projectFile = join(dir, 'project-directory.json');
  writeFileSync(postFile, JSON.stringify(postMappingDoc(expiresAt)));
  writeFileSync(projectFile, JSON.stringify(projectDirectoryDoc(expiresAt)));
  const sources: DecisionRoutingSources = {
    posts: loadPostHolderSource({ file: postFile }),
    projects: loadProjectDirectorySource({ file: projectFile }),
  };
  rmSync(dir, { recursive: true, force: true });
  return sources;
};

/** 企业岗位源：只回答 dm-lead，现任可以重复（用来钉住 qualifiedAssigneesOf 的去重）。 */
const enterprisePostSource = (): DecisionRoutingSources['posts'] => ({
  kind: 'enterprise',
  fetchHolders: (postId) => (postId === 'clinical.dm-lead' ? ['alice', 'alice'] : []),
});

/** 企业项目目录源：逐项目问询 + 平台级负责人名单。 */
const enterpriseProjectSource = (): DecisionRoutingSources['projects'] => ({
  kind: 'enterprise',
  fetchProject: (projectId) =>
    projectId === 'proj-1' ? { owner: 'rita', members: ['alice', 'bob', 'rita'] } : undefined,
  platformOwners: ['patty', 'quinn'],
});

const assertConfigInvalid = (validate: (value: unknown) => unknown, value: unknown, detail: string): void => {
  assert.throws(
    () => validate(value),
    (error: unknown): error is PlatformError =>
      error instanceof PlatformError && error.code === 'PLATFORM_CONFIG_INVALID' && error.message === detail,
  );
};

test('validatePostDirectoryConfig / validateProjectDirectoryConfig：合法通过，非法形状、未知键、空 file 按键路径抛 PLATFORM_CONFIG_INVALID', () => {
  assert.deepEqual(validatePostDirectoryConfig({ file: 'posts.json' }), { file: 'posts.json' });
  assert.deepEqual(validateProjectDirectoryConfig({ file: 'projects.json' }), { file: 'projects.json' });
  for (const bad of [undefined, null, 42, 'posts.json', []]) {
    assertConfigInvalid(validatePostDirectoryConfig, bad, 'postDirectory');
    assertConfigInvalid(validateProjectDirectoryConfig, bad, 'projectDirectory');
  }
  assertConfigInvalid(validatePostDirectoryConfig, { file: 'a.json', path: 'b' }, 'postDirectory.path');
  assertConfigInvalid(validatePostDirectoryConfig, { file: '' }, 'postDirectory.file');
  assertConfigInvalid(validateProjectDirectoryConfig, { file: 'a.json', url: 'b' }, 'projectDirectory.url');
  assertConfigInvalid(validateProjectDirectoryConfig, { file: '' }, 'projectDirectory.file');
});

test('岗位条目：过渡源给出条目并带映射 expiresAt（已过期也照常给出），映射没有该岗位返回 undefined，企业源 transitional 为 false', () => {
  const sources = loadSourcesFromFiles(FUTURE);
  assert.deepEqual(postDirectoryEntryOf(sources.posts, 'clinical.dm-lead', T0_MS), {
    postId: 'clinical.dm-lead',
    holders: ['alice', 'bob', 'zed'],
    transitional: true,
    expiresAt: FUTURE,
  });
  assert.equal(postDirectoryEntryOf(sources.posts, 'clinical.unknown', T0_MS), undefined);

  const expired = loadSourcesFromFiles(PAST);
  assert.equal(postDirectoryIsExpired(expired.posts, T0_MS), true);
  assert.deepEqual(postDirectoryEntryOf(expired.posts, 'clinical.dm-lead', T0_MS), {
    postId: 'clinical.dm-lead',
    holders: ['alice', 'bob', 'zed'],
    transitional: true,
    expiresAt: PAST,
  });

  const entry = postDirectoryEntryOf(enterprisePostSource(), 'clinical.dm-lead', T0_MS);
  assert.deepEqual(entry, { postId: 'clinical.dm-lead', holders: ['alice', 'alice'], transitional: false });
  assert.ok(entry !== undefined && !('expiresAt' in entry));
});

test('项目目录：合法解析与加载取值正确，projectId 重复、members 非字符串数组、expiresAt 不可解析抛 PROJECT_DIRECTORY_INVALID，过期后取值全空', () => {
  assert.deepEqual(parseProjectDirectory(projectDirectoryDoc(FUTURE)), {
    schema: PROJECT_DIRECTORY_SCHEMA,
    transitional: true,
    expiresAt: FUTURE,
    source: 'deployment-config',
    platformOwners: ['patty', 'quinn'],
    projects: [
      { projectId: 'proj-1', owner: 'rita', members: ['alice', 'bob', 'rita'] },
      { projectId: 'proj-2', owner: 'sam', members: ['carol'] },
    ],
  });

  const sources = loadSourcesFromFiles(FUTURE);
  assert.deepEqual(projectMembersOf(sources.projects, 'proj-1', T0_MS), ['alice', 'bob', 'rita']);
  assert.equal(projectOwnerOf(sources.projects, 'proj-1', T0_MS), 'rita');
  assert.deepEqual(projectMembersOf(sources.projects, 'proj-2', T0_MS), ['carol']);
  assert.equal(projectOwnerOf(sources.projects, 'proj-2', T0_MS), 'sam');
  assert.deepEqual(platformOwnersOf(sources.projects, T0_MS), ['patty', 'quinn']);
  assert.deepEqual(projectMembersOf(sources.projects, 'proj-unknown', T0_MS), []);
  assert.equal(projectOwnerOf(sources.projects, 'proj-unknown', T0_MS), undefined);
  assert.equal(projectDirectoryIsExpired(sources.projects, T0_MS), false);

  const duplicate = projectDirectoryDoc(FUTURE) as { projects: unknown[] };
  duplicate.projects[1] = { projectId: 'proj-1', members: ['x'] };
  assert.throws(
    () => parseProjectDirectory(duplicate),
    (error: unknown): error is PlatformError =>
      error instanceof PlatformError && error.code === 'PROJECT_DIRECTORY_INVALID' &&
      error.message.includes('projects[1].projectId'),
  );
  const badMembers = {
    ...(projectDirectoryDoc(FUTURE) as Record<string, unknown>),
    projects: [{ projectId: 'proj-1', members: ['alice', 3] }],
  };
  assert.throws(
    () => parseProjectDirectory(badMembers),
    (error: unknown): error is PlatformError =>
      error instanceof PlatformError && error.code === 'PROJECT_DIRECTORY_INVALID' &&
      error.message.includes('projects[0].members'),
  );
  assert.throws(
    () => parseProjectDirectory({ ...(projectDirectoryDoc(FUTURE) as Record<string, unknown>), expiresAt: 'not-a-time' }),
    (error: unknown): error is PlatformError =>
      error instanceof PlatformError && error.code === 'PROJECT_DIRECTORY_INVALID' &&
      error.message.includes('expiresAt'),
  );

  const expired = loadSourcesFromFiles(PAST);
  assert.equal(projectDirectoryIsExpired(expired.projects, T0_MS), true);
  assert.deepEqual(projectMembersOf(expired.projects, 'proj-1', T0_MS), []);
  assert.equal(projectOwnerOf(expired.projects, 'proj-1', T0_MS), undefined);
  assert.deepEqual(platformOwnersOf(expired.projects, T0_MS), []);
});

test('routingInputOf：directory 含本决定岗位、project-owner、platform-owner 三个条目，projectMembers 与 now 如实带入', () => {
  const sources = loadSourcesFromFiles(FUTURE);
  const request = { postId: 'clinical.dm-lead', projectId: 'proj-1', now: T0 };
  assert.deepEqual(routingInputOf(sources, request), {
    directory: [
      { postId: 'clinical.dm-lead', holders: ['alice', 'bob', 'zed'], transitional: true, expiresAt: FUTURE },
      { postId: 'project-owner', holders: ['rita', 'sam'], transitional: true, expiresAt: FUTURE },
      { postId: 'platform-owner', holders: ['patty', 'quinn'], transitional: true, expiresAt: FUTURE },
    ],
    projectMembers: ['alice', 'bob', 'rita'],
    now: T0,
  });
  const enterpriseSources: DecisionRoutingSources = { posts: enterprisePostSource(), projects: enterpriseProjectSource() };
  assert.deepEqual(routingInputOf(enterpriseSources, request), {
    directory: [
      { postId: 'clinical.dm-lead', holders: ['alice', 'alice'], transitional: false },
      { postId: 'project-owner', holders: ['rita'], transitional: false },
      { postId: 'platform-owner', holders: ['patty', 'quinn'], transitional: false },
    ],
    projectMembers: ['alice', 'bob', 'rita'],
    now: T0,
  });
});

test('qualifiedAssigneesOf：岗位现任 ∩ 项目成员（去重、保持现任顺序），负责人不在成员里不出现，任一来源过期为空', () => {
  const sources = loadSourcesFromFiles(FUTURE);
  const request = { postId: 'clinical.dm-lead', projectId: 'proj-1', now: T0 };
  assert.deepEqual(qualifiedAssigneesOf(sources, request), ['alice', 'bob']);
  assert.deepEqual(
    qualifiedAssigneesOf(sources, { postId: 'clinical.dm-lead', projectId: 'proj-2', now: T0 }),
    [],
  );
  const deduped: DecisionRoutingSources = { posts: enterprisePostSource(), projects: enterpriseProjectSource() };
  assert.deepEqual(qualifiedAssigneesOf(deduped, request), ['alice']);
  const expiredPosts: DecisionRoutingSources = { posts: loadSourcesFromFiles(PAST).posts, projects: sources.projects };
  assert.deepEqual(qualifiedAssigneesOf(expiredPosts, request), []);
  const expiredProjects: DecisionRoutingSources = { posts: sources.posts, projects: loadSourcesFromFiles(PAST).projects };
  assert.deepEqual(qualifiedAssigneesOf(expiredProjects, request), []);
});

/** 建一个第 0 级等待的包：routing.assignees 留空，路由完全交给内核按输入求解。 */
const buildPackage = (postId: string): DecisionPackage =>
  buildDecisionPackage({
    packageId: 'pkg-1',
    subject: '投放额度决定',
    scenarioId: 'scenario-1',
    evidence: [{ ref: 'knowledge:k-1@2' }],
    counterEvidence: [{ ref: 'artifact:abc123' }],
    options: [{ id: 'go', summary: '继续投放' }],
    recommendation: 'go',
    rejectedOptions: [],
    validUntil: at(7 * 24 * 3600),
    waitPolicy: { levelTimeoutSeconds: [3600, 7200, 14400], onExpiry: 'hold' },
    routing: { postId, assignees: [] },
    createdAt: T0,
  });

test('与 runtime 内核对拍：有人时 ok 在第 0 级；岗位无人升到 project-owner；过渡映射已过期得到 ROUTE_MANUAL_DISPATCH', () => {
  const sources = loadSourcesFromFiles(FUTURE);
  const routed = resolveRoute(buildPackage('clinical.dm-lead'), routingInputOf(sources, { postId: 'clinical.dm-lead', projectId: 'proj-1', now: T0 }));
  assert.deepEqual(routed, { ok: true, level: 0, postId: 'clinical.dm-lead', assignees: ['alice', 'bob'] });

  const escalated = escalatePackage(
    buildPackage('clinical.dm'),
    routingInputOf(sources, { postId: 'clinical.dm', projectId: 'proj-1', now: T0 }),
  );
  assert.equal(escalated.status, 'ESCALATED');
  assert.equal(escalated.routing.level, 1);
  assert.deepEqual(escalated.routing.assignees, ['rita']);

  const expired = loadSourcesFromFiles(PAST);
  const expiredInput = routingInputOf(expired, { postId: 'clinical.dm-lead', projectId: 'proj-1', now: T0 });
  assert.deepEqual(resolveRoute(buildPackage('clinical.dm-lead'), expiredInput), {
    ok: false,
    code: 'ROUTE_MANUAL_DISPATCH',
    reason: 'TRANSITIONAL_MAPPING_EXPIRED',
  });
  const expiredPackage = escalatePackage(
    buildPackage('clinical.dm'),
    routingInputOf(expired, { postId: 'clinical.dm', projectId: 'proj-1', now: T0 }),
  );
  assert.equal(expiredPackage.status, 'EXPIRED');
  assert.deepEqual(expiredPackage.routing.assignees, []);
});
