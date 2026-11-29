/** DSH-002 回归（docs/DSH-DEFECT-REPORT-2026-11-27.md）：PUT /api/data-boundary 必须经过
 *  明确的策略动作；服务身份与 deny-all 策略被拒且无文件副作用；合法 operator 成功并留审计。
 *  全部走临时开关文件，不触碰真实 .runtime/data-boundary.json。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { existsSync, readFileSync } from 'node:fs';
import { PlatformControlService } from '../src/service.js';
import { startWorkbenchServer, type RunningWorkbenchApi } from '../src/http.js';
import { AuthorizationError, LocalOperatorPolicy, type PlatformPolicy, type Principal } from '../src/policy.js';

const operator: Principal = { actorId: 'session:boundary', kind: 'operator' };
const servicePrincipal: Principal = { actorId: 'service:worker', kind: 'service' };

const setup = async (policy: PlatformPolicy) => {
  const root = mkdtempSync(join(tmpdir(), 'ctrl-boundary-authz-'));
  const file = join(root, 'nested', 'data-boundary.json');
  const service = new PlatformControlService(join(root, 'control.sqlite'), null, policy);
  const api: RunningWorkbenchApi = await startWorkbenchServer({ service, authenticate: () => operator, dataBoundaryFile: file });
  return { root, file, service, api };
};

const call = async (api: RunningWorkbenchApi, method: string, path: string, body?: unknown) => {
  const response = await fetch(`${api.url}${path}`, {
    method,
    headers: body === undefined ? {} : { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: response.status, body: (await response.json()) as Record<string, unknown> };
};

const denyAll: PlatformPolicy = {
  authorize: (principal, action) => {
    throw new AuthorizationError('PLATFORM_AUTHORIZATION_DENIED', action);
  },
};

test('DSH-002 服务身份 PUT data-boundary 被拒且无文件副作用', async (t) => {
  const { root, file, service, api } = await setup(new LocalOperatorPolicy());
  t.after(async () => {
    await api.close();
    service.close();
    rmSync(root, { recursive: true, force: true });
  });

  // 服务身份 authenticate 通道直连：用一个只回 service 主体的第二服务器验证拒绝路径。
  const serviceRoot = join(root, 'svc');
  const serviceFile = join(serviceRoot, 'data-boundary.json');
  const serviceApi: RunningWorkbenchApi = await startWorkbenchServer({
    service,
    authenticate: () => servicePrincipal,
    dataBoundaryFile: serviceFile,
  });
  t.after(async () => {
    await serviceApi.close();
  });

  const result = await call(serviceApi, 'PUT', '/api/data-boundary', { dataSecurity: false });
  assert.ok(result.status === 403, `服务身份写配置必须被拒（实际 ${result.status}）`);
  assert.equal(existsSync(serviceFile), false, '被拒请求不得创建开关文件');
  assert.equal(result.body.ok, false);
});

test('DSH-002 deny-all 策略：operator PUT 被拒且开关文件不变', async (t) => {
  const { root, file, service, api } = await setup(denyAll);
  t.after(async () => {
    await api.close();
    service.close();
    rmSync(root, { recursive: true, force: true });
  });

  const result = await call(api, 'PUT', '/api/data-boundary', { dataSecurity: false });
  assert.ok(result.status === 403, `deny-all 策略必须拒绝写入（实际 ${result.status}）`);
  assert.equal(existsSync(file), false, '被拒请求不得创建开关文件');

  // 合法读取（GET）不被 deny-all 写权限误伤：读取是既有授权读取面。
  const read = await call(api, 'GET', '/api/data-boundary');
  assert.equal(read.status, 200);
  assert.equal(read.body.dataSecurity, true, '读取走缺省安全值，文件未被改动');
});

test('DSH-002 合法 operator 写入成功并留下安全审计（动作 DATA_BOUNDARY_CHANGED）', async (t) => {
  const { root, file, service, api } = await setup(new LocalOperatorPolicy());
  t.after(async () => {
    await api.close();
    service.close();
    rmSync(root, { recursive: true, force: true });
  });

  const result = await call(api, 'PUT', '/api/data-boundary', { dataSecurity: false });
  assert.equal(result.status, 200);
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).dataSecurity, false);

  const audit = service.audit(0, 100, operator);
  const entry = audit.items.find((item) => item.action === 'DATA_BOUNDARY_CHANGED');
  assert.ok(entry, '写入必须留审计记录');
  assert.equal(entry.actor, operator.actorId);
  assert.equal((entry.details as { dataSecurity?: boolean }).dataSecurity, false, '审计记录写入值（不含密钥）');
});
