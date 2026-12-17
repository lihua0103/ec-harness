/** 创建命令幂等键（idempotency_records）：同键同体返回原引用、同键异体 409、无键照旧、不同键各建一条。
 *  projects 与 works 两个创建命令各覆盖一遍；直接走仓库层（与 service 内同一段代码），
 *  用 store.db 断言幂等记录行数。全部合成数据/临时目录。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PlatformStore } from '../src/store.js';
import { PlatformControlService } from '../src/service.js';
import { startWorkbenchServer, type RunningWorkbenchApi } from '../src/http.js';
import { PlatformError } from '../src/registry.js';
import { ProjectRepository } from '../src/projects.js';
import { WorkRepository } from '../src/works.js';
import type { Principal } from '../src/policy.js';
import { draft } from './helpers.js';
import type { IdempotencyContext } from '../src/api-data/idempotency-store.js';

const actor = 'session:idempotency-key';
const tenant = 'tenant-a';

const ctx = (key: string): IdempotencyContext => ({ key, tenant, subject: actor });

/** 临时库 + 两个仓库；用例结束关闭连接并删目录。 */
const fixture = () => {
  const root = mkdtempSync(join(tmpdir(), 'platform-idempotency-'));
  const store = new PlatformStore(join(root, 'control.sqlite'));
  return {
    store,
    projects: new ProjectRepository(store),
    works: new WorkRepository(store),
    close: () => {
      store.close();
      rmSync(root, { recursive: true, force: true });
    },
  };
};

/** 按动作统计幂等记录行数：证明「库里只有一条记录」。 */
const idempotentRows = (store: PlatformStore, action: string): number => {
  const row = store.db
    .prepare('SELECT COUNT(*) AS count FROM idempotency_records WHERE tenant=? AND subject=? AND action=?')
    .get(tenant, actor, action) as { count: number };
  return Number(row.count);
};

/** 把一次调用归类成 'FULFILLED' 或错误码，用于同键异体断言。 */
const rejectionCode = (action: () => unknown): string => {
  try {
    action();
    return 'FULFILLED';
  } catch (error) {
    return error instanceof PlatformError ? error.code : error instanceof Error ? error.message : 'UNKNOWN';
  }
};

test('项目创建：同键同体返回同一 projectId，且库里只有一条幂等记录', () => {
  const f = fixture();
  try {
    const first = f.projects.create({ name: '合成项目', code: 'SYN' }, actor, ctx('project-same'));
    const second = f.projects.create({ name: '合成项目', code: 'SYN' }, actor, ctx('project-same'));
    assert.equal(second.projectId, first.projectId);
    assert.equal(f.projects.list().length, 1, '同键同体不得建出第二行');
    assert.equal(idempotentRows(f.store, 'project.create'), 1);
  } finally {
    f.close();
  }
});

test('项目创建：同键异体抛 IDEMPOTENCY_KEY_CONFLICT，且不新建项目', () => {
  const f = fixture();
  try {
    const first = f.projects.create({ name: '合成项目', code: 'SYN' }, actor, ctx('project-diff-body'));
    const code = rejectionCode(() =>
      f.projects.create({ name: '另一个项目', code: 'SYN' }, actor, ctx('project-diff-body')),
    );
    assert.equal(code, 'IDEMPOTENCY_KEY_CONFLICT');
    assert.equal(f.projects.list().length, 1, '冲突不得建行');
    assert.equal(f.projects.list()[0].projectId, first.projectId);
  } finally {
    f.close();
  }
});

test('项目创建：不传幂等上下文时两次相同请求体各建一条（向后兼容）', () => {
  const f = fixture();
  try {
    const first = f.projects.create({ name: '合成项目', code: 'SYN' }, actor);
    const second = f.projects.create({ name: '合成项目', code: 'SYN' }, actor);
    assert.notEqual(second.projectId, first.projectId);
    assert.equal(f.projects.list().length, 2);
    assert.equal(idempotentRows(f.store, 'project.create'), 0, '无键时不登记幂等记录');
  } finally {
    f.close();
  }
});

test('项目创建：两个不同幂等键 + 同一请求体建出两条', () => {
  const f = fixture();
  try {
    const first = f.projects.create({ name: '合成项目', code: 'SYN' }, actor, ctx('project-key-a'));
    const second = f.projects.create({ name: '合成项目', code: 'SYN' }, actor, ctx('project-key-b'));
    assert.notEqual(second.projectId, first.projectId);
    assert.equal(f.projects.list().length, 2);
    assert.equal(idempotentRows(f.store, 'project.create'), 2);
  } finally {
    f.close();
  }
});

const workDraft = (title: string) => ({
  projectId: 'SYN-PROJECT', appId: 'listing', appVersion: '1.0.0', title,
});

test('工作创建：同键同体返回同一 workId，且库里只有一条幂等记录', () => {
  const f = fixture();
  try {
    const first = f.works.create(workDraft('合成工作'), actor, ctx('work-same'));
    const second = f.works.create(workDraft('合成工作'), actor, ctx('work-same'));
    assert.equal(second.workId, first.workId);
    assert.equal(f.works.list(undefined, 0, 100).total, 1, '同键同体不得建出第二行');
    assert.equal(idempotentRows(f.store, 'work.create'), 1);
  } finally {
    f.close();
  }
});

test('工作创建：同键异体抛 IDEMPOTENCY_KEY_CONFLICT，且不新建工作', () => {
  const f = fixture();
  try {
    const first = f.works.create(workDraft('合成工作'), actor, ctx('work-diff-body'));
    const code = rejectionCode(() => f.works.create(workDraft('另一个工作'), actor, ctx('work-diff-body')));
    assert.equal(code, 'IDEMPOTENCY_KEY_CONFLICT');
    assert.equal(f.works.list(undefined, 0, 100).total, 1, '冲突不得建行');
    assert.equal(f.works.list(undefined, 0, 100).items[0].workId, first.workId);
  } finally {
    f.close();
  }
});

test('工作创建：不传幂等上下文时两次相同请求体各建一条（向后兼容）', () => {
  const f = fixture();
  try {
    const first = f.works.create(workDraft('合成工作'), actor);
    const second = f.works.create(workDraft('合成工作'), actor);
    assert.notEqual(second.workId, first.workId);
    assert.equal(f.works.list(undefined, 0, 100).total, 2);
    assert.equal(idempotentRows(f.store, 'work.create'), 0, '无键时不登记幂等记录');
  } finally {
    f.close();
  }
});

// ── HTTP 段：请求头读取（大小写不敏感）、409 映射与无键向后兼容 ──

const operator: Principal = { actorId: 'session:idempotency-http', kind: 'operator' };

const httpSetup = async () => {
  const root = await mkdtemp(join(tmpdir(), 'platform-idempotency-http-'));
  const service = new PlatformControlService(join(root, 'control.sqlite'));
  service.registerApp(draft(), operator);
  service.setDefaultRelease('listing', '1.0.0', { expectedRevision: null }, operator);
  const api = await startWorkbenchServer({ service, authenticate: () => operator });
  return { root, service, api };
};

const post = async (
  api: RunningWorkbenchApi, path: string, body: unknown, idempotencyKey?: string,
): Promise<{ status: number; body: Record<string, unknown> }> => {
  const response = await fetch(`${api.url}${path}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(idempotencyKey !== undefined ? { 'Idempotency-Key': idempotencyKey } : {}),
    },
    body: JSON.stringify(body),
  });
  const text = await response.text();
  return { status: response.status, body: text ? JSON.parse(text) as Record<string, unknown> : {} };
};

test('HTTP POST /api/projects：同键同体返原引用、同键异体 409、无键两次两条', async () => {
  const ctx = await httpSetup();
  try {
    const first = await post(ctx.api, '/api/projects', { name: 'HTTP 幂等项目', code: 'H1' }, 'http-project-1');
    assert.equal(first.status, 201);
    const replay = await post(ctx.api, '/api/projects', { name: 'HTTP 幂等项目', code: 'H1' }, 'http-project-1');
    assert.equal(replay.status, 201);
    assert.equal(replay.body.projectId, first.body.projectId);
    const conflict = await post(ctx.api, '/api/projects', { name: 'HTTP 异体项目', code: 'H2' }, 'http-project-1');
    assert.equal(conflict.status, 409);
    assert.equal(conflict.body.code, 'IDEMPOTENCY_KEY_CONFLICT');
    const a = await post(ctx.api, '/api/projects', { name: '无键项目' });
    const b = await post(ctx.api, '/api/projects', { name: '无键项目' });
    assert.notEqual(a.body.projectId, b.body.projectId);
    assert.equal(ctx.service.listProjects(operator).length, 3);
  } finally {
    await ctx.api.close();
    ctx.service.close();
    await rm(ctx.root, { recursive: true, force: true });
  }
});

test('HTTP POST /api/works：同键同体返原引用、同键异体 409', async () => {
  const ctx = await httpSetup();
  try {
    const project = ctx.service.createProject({ name: 'HTTP Works 项目' }, operator);
    const body = { projectId: project.projectId, appId: 'listing', appVersion: '1.0.0', title: 'HTTP 幂等工作' };
    const first = await post(ctx.api, '/api/works', body, 'http-work-1');
    assert.equal(first.status, 201);
    const replay = await post(ctx.api, '/api/works', body, 'http-work-1');
    assert.equal(replay.status, 201);
    assert.equal(replay.body.workId, first.body.workId);
    const conflict = await post(ctx.api, '/api/works', { ...body, title: '异体标题' }, 'http-work-1');
    assert.equal(conflict.status, 409);
    assert.equal(conflict.body.code, 'IDEMPOTENCY_KEY_CONFLICT');
    assert.equal(ctx.service.listWorks(undefined, 0, 100, operator).total, 1);
  } finally {
    await ctx.api.close();
    ctx.service.close();
    await rm(ctx.root, { recursive: true, force: true });
  }
});

test('HTTP POST workspaces：executionDirectory 落库，复开服务后读回一致', async () => {
  const ctx = await httpSetup();
  let reopened: PlatformControlService | undefined;
  let closed = false;
  const executionRoot = await mkdtemp(join(tmpdir(), 'platform-exec-dir-'));
  try {
    const project = ctx.service.createProject({ name: 'HTTP 执行目录项目' }, operator);
    const executionDirectory = join(executionRoot, 'exec-host');
    await mkdir(executionDirectory, { recursive: true });
    const create = await post(ctx.api, `/api/projects/${project.projectId}/workspaces`, {
      name: 'HTTP 工作空间', directory: executionRoot, executionDirectory,
    });
    assert.equal(create.status, 201);
    assert.equal(create.body.executionDirectory, await realpath(executionDirectory), '响应应返回规范化的执行主机路径');
    await ctx.api.close();
    ctx.service.close();
    closed = true;
    reopened = new PlatformControlService(join(ctx.root, 'control.sqlite'));
    const record = reopened.projectWorkspaces(project.projectId, operator)[0];
    assert.equal(record.executionDirectory, create.body.executionDirectory, '复开后读回的 executionDirectory 应一致');
  } finally {
    if (!closed) {
      await ctx.api.close();
      ctx.service.close();
    }
    reopened?.close();
    await rm(ctx.root, { recursive: true, force: true });
    await rm(executionRoot, { recursive: true, force: true });
  }
});
