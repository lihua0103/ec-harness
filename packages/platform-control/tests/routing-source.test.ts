// 路由来源适配：覆盖「两个文件都配置」「都不配置」「配置了但文件不可读 / 内容不合 schema」三条契约，
// 并用 runtime 的 resolveRoute / escalatePackage 对拍：合法岗位得到路由、过期条目得到人工派发。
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
import { loadPostHolderSource } from '../src/autonomy/post-directory.js';
import { loadProjectDirectorySource, PROJECT_DIRECTORY_SCHEMA } from '../src/autonomy/project-directory.js';
import { routingInputOf, type DecisionRoutingSources } from '../src/autonomy/routing-input.js';
import { createRoutingSource, PLATFORM_OWNER_POST_ID, PROJECT_OWNER_POST_ID } from '../src/autonomy/routing-source.js';

const T0 = '2026-06-01T00:00:00.000Z';
/** 过渡文档到期时间：适配器按调用时刻判定到期，故未来取远期固定值、过期取过去固定值。 */
const FAR_FUTURE = '2999-12-31T00:00:00.000Z';
const LONG_AGO = '2000-01-01T00:00:00.000Z';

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

/** 过渡项目目录文档：proj-1 负责人 rita 且 rita 在成员里，proj-2 负责人 sam、成员 carol。 */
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

/** 在临时目录里写两份目录文件，返回两个绝对路径。 */
const writeDirectoryFiles = (expiresAt: string): { postFile: string; projectFile: string; dir: string } => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-routing-source-'));
  const postFile = join(dir, 'post-mapping.json');
  const projectFile = join(dir, 'project-directory.json');
  writeFileSync(postFile, JSON.stringify(postMappingDoc(expiresAt)));
  writeFileSync(projectFile, JSON.stringify(projectDirectoryDoc(expiresAt)));
  return { postFile, projectFile, dir };
};

/** 直接经两个加载器装配来源，供 routingInputOf 对照。 */
const loadSources = (postFile: string, projectFile: string): DecisionRoutingSources => ({
  posts: loadPostHolderSource({ file: postFile }),
  projects: loadProjectDirectorySource({ file: projectFile }),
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
    validUntil: '2999-12-31T00:00:00.000Z',
    waitPolicy: { levelTimeoutSeconds: [3600, 7200, 14400], onExpiry: 'hold' },
    routing: { postId, assignees: [] },
    createdAt: T0,
  });

const context = { scenarioId: 'scenario-1', runId: 'run-1', workId: 'work-1' };

test('两个文件都配置：routingOf 与直接调 routingInputOf 逐字段一致，含目录内全部岗位与成员并集', () => {
  const { postFile, projectFile, dir } = writeDirectoryFiles(FAR_FUTURE);
  try {
    const source = createRoutingSource({ postDirectoryFile: postFile, projectDirectoryFile: projectFile });
    const input = source.routingOf(context);
    const sources = loadSources(postFile, projectFile);

    // 上下文不带岗位/项目/时刻，适配器给出全量目录：now 为调用时刻，成员取各项目并集。
    assert.equal(Number.isFinite(Date.parse(input.now)), true);
    assert.deepEqual(input.projectMembers, ['alice', 'bob', 'rita', 'carol']);
    assert.deepEqual(input.directory.map((entry) => entry.postId), ['clinical.dm-lead', 'clinical.dm', 'project-owner', 'platform-owner']);

    // 每个岗位条目与 routingInputOf 为该岗位产出的第 0 级条目逐字段相同。
    for (const postId of ['clinical.dm-lead', 'clinical.dm']) {
      const expected = routingInputOf(sources, { postId, projectId: 'proj-1', now: input.now });
      assert.deepEqual(input.directory.find((entry) => entry.postId === postId), expected.directory[0]);
      assert.deepEqual(input.directory.slice(2), expected.directory.slice(1));
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('单岗位单项目目录：routingOf 的结果与 routingInputOf 完全相等', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-routing-source-single-'));
  try {
    const postFile = join(dir, 'post-mapping.json');
    const projectFile = join(dir, 'project-directory.json');
    writeFileSync(postFile, JSON.stringify({
      schema: 'dsh.post-mapping/1',
      transitional: true,
      expiresAt: FAR_FUTURE,
      source: 'deployment-config',
      posts: [{ postId: 'clinical.dm-lead', holders: ['alice', 'bob', 'zed'] }],
    }));
    writeFileSync(projectFile, JSON.stringify({
      schema: PROJECT_DIRECTORY_SCHEMA,
      transitional: true,
      expiresAt: FAR_FUTURE,
      source: 'deployment-config',
      platformOwners: ['patty'],
      projects: [{ projectId: 'proj-1', owner: 'rita', members: ['alice', 'bob', 'rita'] }],
    }));
    const source = createRoutingSource({ postDirectoryFile: postFile, projectDirectoryFile: projectFile });
    const input = source.routingOf(context);
    assert.deepEqual(input, routingInputOf(loadSources(postFile, projectFile), {
      postId: 'clinical.dm-lead',
      projectId: 'proj-1',
      now: input.now,
    }));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('与 runtime 内核对拍：合法岗位在第 0 级有合格对象，岗位无人升到 project-owner，过渡映射过期得到 ROUTE_MANUAL_DISPATCH', () => {
  const fresh = writeDirectoryFiles(FAR_FUTURE);
  const expired = writeDirectoryFiles(LONG_AGO);
  try {
    const source = createRoutingSource({ postDirectoryFile: fresh.postFile, projectDirectoryFile: fresh.projectFile });
    const routed = resolveRoute(buildPackage('clinical.dm-lead'), source.routingOf(context));
    assert.deepEqual(routed, { ok: true, level: 0, postId: 'clinical.dm-lead', assignees: ['alice', 'bob'] });

    const escalated = escalatePackage(buildPackage('clinical.dm'), source.routingOf(context));
    assert.equal(escalated.status, 'ESCALATED');
    assert.equal(escalated.routing.level, 1);
    assert.deepEqual(escalated.routing.assignees, ['rita']);

    const expiredSource = createRoutingSource({ postDirectoryFile: expired.postFile, projectDirectoryFile: expired.projectFile });
    assert.deepEqual(resolveRoute(buildPackage('clinical.dm-lead'), expiredSource.routingOf(context)), {
      ok: false,
      code: 'ROUTE_MANUAL_DISPATCH',
      reason: 'TRANSITIONAL_MAPPING_EXPIRED',
    });
    assert.equal(escalatePackage(buildPackage('clinical.dm'), expiredSource.routingOf(context)).status, 'EXPIRED');
  } finally {
    for (const { dir } of [fresh, expired]) rmSync(dir, { recursive: true, force: true });
  }
});

test('两个都不配置：不抛错，空目录，内核不给自动路由', () => {
  const source = createRoutingSource({});
  const input = source.routingOf(context);
  assert.deepEqual(input.projectMembers, []);
  assert.deepEqual(input.directory.map((entry) => entry.postId), ['project-owner', 'platform-owner']);
  assert.deepEqual(input.directory.map((entry) => entry.holders), [[], []]);
  assert.equal(Number.isFinite(Date.parse(input.now)), true);

  const resolved = resolveRoute(buildPackage('clinical.dm-lead'), input);
  assert.equal(resolved.ok, false);
  // 空目录没有任何岗位条目，内核按「本层无合格对象」判定（人工分派由过期条目触发，见上一用例）。
  assert.deepEqual(resolved, { ok: false, code: 'NO_QUALIFIED_ROUTE', level: 0 });
  assert.equal(escalatePackage(buildPackage('clinical.dm-lead'), input).status, 'EXPIRED');
});

test('配置了但文件不存在：抛目录模块的不可读错误码 ENOENT；内容不合 schema 抛各自的错误码', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-routing-source-bad-'));
  try {
    const missing = join(dir, 'missing.json');
    assert.throws(
      () => createRoutingSource({ postDirectoryFile: missing }),
      (error: unknown): error is NodeJS.ErrnoException => (error as NodeJS.ErrnoException).code === 'ENOENT',
    );
    assert.throws(
      () => createRoutingSource({ projectDirectoryFile: missing }),
      (error: unknown): error is NodeJS.ErrnoException => (error as NodeJS.ErrnoException).code === 'ENOENT',
    );

    const badPost = join(dir, 'bad-post.json');
    writeFileSync(badPost, JSON.stringify({ ...(postMappingDoc(FAR_FUTURE) as Record<string, unknown>), schema: 'dsh.post-mapping/2' }));
    assert.throws(
      () => createRoutingSource({ postDirectoryFile: badPost }),
      (error: unknown): error is { code: string } => (error as { code: string }).code === 'POST_MAPPING_NOT_MARKED_TRANSITIONAL',
    );

    const badProject = join(dir, 'bad-project.json');
    writeFileSync(badProject, JSON.stringify({ ...(projectDirectoryDoc(FAR_FUTURE) as Record<string, unknown>), projects: 'nope' }));
    assert.throws(
      () => createRoutingSource({ projectDirectoryFile: badProject }),
      (error: unknown): error is { code: string } => (error as { code: string }).code === 'PROJECT_DIRECTORY_INVALID',
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('空文件与半截 JSON：两个加载链都抛带 code 的错误，不是裸 SyntaxError', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-routing-source-broken-json-'));
  try {
    const empty = join(dir, 'empty.json');
    writeFileSync(empty, '');
    const truncated = join(dir, 'truncated.json');
    writeFileSync(truncated, JSON.stringify(postMappingDoc(FAR_FUTURE)).slice(0, 40));

    const expectCode = (code: string) => (error: unknown): error is { code: string } =>
      (error as { code: string }).code === code && !(error instanceof SyntaxError);

    // 岗位映射：空文件 / 半截 JSON 都折算成映射文档形状不合法。
    assert.throws(() => createRoutingSource({ postDirectoryFile: empty }), expectCode('POST_MAPPING_SHAPE_INVALID'));
    assert.throws(() => createRoutingSource({ postDirectoryFile: truncated }), expectCode('POST_MAPPING_SHAPE_INVALID'));
    assert.throws(() => loadPostHolderSource({ file: truncated }), expectCode('POST_MAPPING_SHAPE_INVALID'));

    // 项目目录：空文件 / 半截 JSON 都折算成目录文档不合法。
    assert.throws(() => createRoutingSource({ projectDirectoryFile: empty }), expectCode('PROJECT_DIRECTORY_INVALID'));
    assert.throws(() => createRoutingSource({ projectDirectoryFile: truncated }), expectCode('PROJECT_DIRECTORY_INVALID'));
    assert.throws(() => loadProjectDirectorySource({ file: truncated }), expectCode('PROJECT_DIRECTORY_INVALID'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('岗位映射写了与升级条目同名的实体岗位：实体条目被丢弃，project-owner / platform-owner 仍由项目目录合成', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-routing-source-shadow-'));
  try {
    const postFile = join(dir, 'post-mapping.json');
    const projectFile = join(dir, 'project-directory.json');
    // 实体条目排在合成条目之前（映射里的岗位条目一律先入目录），且未过期——若保留就会压过合成条目。
    writeFileSync(postFile, JSON.stringify({
      schema: 'dsh.post-mapping/1',
      transitional: true,
      expiresAt: FAR_FUTURE,
      source: 'deployment-config',
      posts: [
        { postId: PROJECT_OWNER_POST_ID, holders: ['intruder'] },
        { postId: PLATFORM_OWNER_POST_ID, holders: ['intruder'] },
        { postId: 'clinical.dm', holders: ['carol'] },
      ],
    }));
    writeFileSync(projectFile, JSON.stringify(projectDirectoryDoc(FAR_FUTURE)));
    const source = createRoutingSource({ postDirectoryFile: postFile, projectDirectoryFile: projectFile });
    const input = source.routingOf(context);

    assert.deepEqual(input.directory.map((entry) => entry.postId), ['clinical.dm', 'project-owner', 'platform-owner']);
    const owners = input.directory.filter((entry) => entry.postId === PROJECT_OWNER_POST_ID);
    const platformOwners = input.directory.filter((entry) => entry.postId === PLATFORM_OWNER_POST_ID);
    assert.equal(owners.length, 1, 'project-owner 只该有合成条目');
    assert.deepEqual(owners[0].holders, ['rita', 'sam']);
    assert.equal(platformOwners.length, 1, 'platform-owner 只该有合成条目');
    assert.deepEqual(platformOwners[0].holders, ['patty', 'quinn']);

    // 升级链没有被劫持：clinical.dm 无人时升到 project-owner 得到目录负责人，而不是实体条目里的 intruder。
    const escalated = escalatePackage(buildPackage('clinical.dm'), input);
    assert.equal(escalated.status, 'ESCALATED');
    assert.equal(escalated.routing.level, 1);
    assert.deepEqual(escalated.routing.assignees, ['rita']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('相对路径按 DSH_HOME 解析，文件只在创建时读一次（改了文件不生效）', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-routing-source-home-'));
  const previousHome = process.env.DSH_HOME;
  try {
    writeFileSync(join(dir, 'posts.json'), JSON.stringify(postMappingDoc(FAR_FUTURE)));
    writeFileSync(join(dir, 'projects.json'), JSON.stringify(projectDirectoryDoc(FAR_FUTURE)));
    process.env.DSH_HOME = dir;
    const source = createRoutingSource({ postDirectoryFile: 'posts.json', projectDirectoryFile: 'projects.json' });
    const before = source.routingOf(context);
    assert.deepEqual(before.directory.find((entry) => entry.postId === 'clinical.dm-lead')?.holders, ['alice', 'bob', 'zed']);

    writeFileSync(join(dir, 'posts.json'), JSON.stringify({
      schema: 'dsh.post-mapping/1',
      transitional: true,
      expiresAt: FAR_FUTURE,
      source: 'deployment-config',
      posts: [{ postId: 'clinical.dm-lead', holders: ['carol'] }],
    }));
    // now 每次取调用时刻，故只比对目录内容：文件改过但装配结果不变。
    const after = source.routingOf(context);
    assert.deepEqual({ directory: after.directory, projectMembers: after.projectMembers },
      { directory: before.directory, projectMembers: before.projectMembers });
  } finally {
    if (previousHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = previousHome;
    rmSync(dir, { recursive: true, force: true });
  }
});
