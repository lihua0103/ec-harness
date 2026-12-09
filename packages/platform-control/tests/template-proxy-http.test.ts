/** H01-02/REG-03①：控制面 /api/templates 代理 + 租户一致性闸。
 *  覆盖：此前控制面无任何 /templates 路由（错误文案却指引「经控制面 /templates/register」）；
 *  注册 201 → latest/list 读到同一版本 → pin 生效；员工/service 主体 403；
 *  部署声明模板租户后，异租户写被 TEMPLATE_TENANT_MISMATCH 拒绝（403），不再「注册成功却永远 EMPTY」。
 *  全部合成数据/临时目录。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PlatformControlService } from '../src/service.js';
import { startWorkbenchServer, type RunningWorkbenchApi } from '../src/http.js';
import { InProcessKnowledgeAccess } from '@ec-clinical/platform-knowledge/access';
import { KnowledgeService } from '@ec-clinical/platform-knowledge';
import type { Principal } from '../src/policy.js';

const operator: Principal = { actorId: 'user:template-admin', kind: 'operator', orgId: 'acme', region: 'eu' };
const serviceActor: Principal = { actorId: 'service:worker', kind: 'service' };
const otherTenant: Principal = { actorId: 'user:other-admin', kind: 'operator', orgId: 'other', region: 'eu' };

interface Ctx {
  root: string;
  service: PlatformControlService;
  knowledge: KnowledgeService;
  api: RunningWorkbenchApi;
}

const setup = async (
  authenticate: (req: unknown) => Principal = () => operator,
  tenant?: { orgId: string; region: string },
): Promise<Ctx> => {
  const root = await mkdtemp(join(tmpdir(), 'platform-template-http-'));
  const knowledge = new KnowledgeService(join(root, 'knowledge.sqlite'));
  if (tenant) knowledge.setTemplateTenant(tenant);
  const service = new PlatformControlService(join(root, 'control.sqlite'), null, undefined, { requireArtifacts: false });
  service.setKnowledgeAccess(new InProcessKnowledgeAccess(knowledge));
  const api = await startWorkbenchServer({ service, authenticate });
  return { root, service, knowledge, api };
};

const teardown = async (ctx: Ctx) => {
  await ctx.api.close();
  ctx.service.close();
  ctx.knowledge.close();
  await rm(ctx.root, { recursive: true, force: true });
};

const register = (url: string, pluginId = 'dm-dvp') =>
  fetch(`${url}/api/templates/register`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ pluginId, assetBase64: Buffer.from('synthetic-template').toString('base64') }),
  });

test('REG-03①：/api/templates 注册→latest/list→pin 全链路（此前无路由）', async () => {
  const ctx = await setup();
  try {
    const url = ctx.api.url;
    const created = await register(url);
    assert.equal(created.status, 201, '控制面必须提供 /api/templates/register（此前 404）');
    const createdBody = (await created.json()) as { version: number; sha256: string; pinnedVersion: number | null };
    assert.equal(createdBody.version, 1);
    assert.equal(createdBody.pinnedVersion, null);

    const latest = await fetch(`${url}/api/templates/latest?pluginId=dm-dvp`);
    assert.equal(latest.status, 200);
    const latestBody = (await latest.json()) as { template: { version: number; sha256: string } | null };
    assert.equal(latestBody.template?.version, 1, '注册后生成端必须经控制面读到同一版本');
    assert.equal(latestBody.template?.sha256, createdBody.sha256);

    const list = await fetch(`${url}/api/templates/list?pluginId=dm-dvp`);
    assert.equal(list.status, 200);
    assert.equal(((await list.json()) as { items: unknown[] }).items.length, 1);

    const pin = await fetch(`${url}/api/templates/pin`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ pluginId: 'dm-dvp', version: 1 }),
    });
    assert.equal(pin.status, 200);
    assert.equal(((await pin.json()) as { pinnedVersion: number | null }).pinnedVersion, 1);
  } finally {
    await teardown(ctx);
  }
});

test('REG-03①：service 主体不得注册/固定（403）', async () => {
  const ctx = await setup(() => serviceActor);
  try {
    assert.equal((await register(ctx.api.url)).status, 403);
    const pin = await fetch(`${ctx.api.url}/api/templates/pin`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ pluginId: 'dm-dvp', version: 1 }),
    });
    assert.equal(pin.status, 403);
  } finally {
    await teardown(ctx);
  }
});

test('REG-03①：部署声明模板租户后，异租户写 → TEMPLATE_TENANT_MISMATCH（403）', async () => {
  const ctx = await setup(() => otherTenant, { orgId: 'acme', region: 'eu' });
  try {
    const response = await register(ctx.api.url);
    assert.equal(response.status, 403, '写读租户键不一致必须显式拒绝，而不是写入另一个租户');
    assert.equal(((await response.json()) as { code: string }).code, 'TEMPLATE_TENANT_MISMATCH');
  } finally {
    await teardown(ctx);
  }
});
