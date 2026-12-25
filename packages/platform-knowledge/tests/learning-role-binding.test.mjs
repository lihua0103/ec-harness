// G6/CR06 自检：学习面受信岗位必须由同一实例权威 Run 登记逐请求解析——单工厂实例、
// 同主体同租户两 run 异岗交错各归各；未知 run / 缺 runId / 占位 run / 登记抛错 /
// 生产缺登记注入一律不盖章（缺证拒绝授权）；跨租户登记不盖章；撤回（登记翻转为未命中）
// 即生效。纯函数级：不起真实服务、不读库、不发外网、不连 PG、不读任何文件路径。
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  bindingTenantMatches,
  learningRoleResolverOfRegistry,
  tenantValueOf,
  trustedRoleOf,
} from '../src/retrieval/learning-role-resolver.ts';

/** 同实例权威登记：两 run 异岗（run-1=dm，run-2=dbd），run-3 无岗位声明，可翻转撤回。 */
const registryOf = (state = {}) => {
  const bindings = {
    'run-1': { context: { orgId: 'acme', region: 'eu', projectId: 'p1' }, role: { roleId: 'clinical.dm' } },
    'run-2': { context: { orgId: 'acme', region: 'eu', projectId: 'p1' }, role: { roleId: 'clinical.dbd', roleVersion: 'v3' } },
    'run-3': { context: { orgId: 'acme', region: 'eu', projectId: 'p1' } },
    ...state,
  };
  return (runId) => bindings[runId];
};
const subject = { actorId: 'u1', kind: 'operator', orgId: 'acme', region: 'eu' };

test('G6：单工厂实例——同主体同租户两 run 异岗交错，各归各不串岗', () => {
  const calls = [];
  const registry = (runId) => {
    calls.push(runId);
    return registryOf()(runId);
  };
  const resolver = learningRoleResolverOfRegistry(registry);
  // 交错请求同一工厂实例：run-1 → dm，run-2 → dbd，再 run-1 → dm（逐请求解析，无缓存串岗）。
  assert.deepEqual(resolver({ ...subject, runId: 'run-1' }), { roleId: 'clinical.dm' });
  assert.deepEqual(resolver({ ...subject, runId: 'run-2' }), { roleId: 'clinical.dbd', roleVersion: 'v3' });
  assert.deepEqual(resolver({ ...subject, runId: 'run-1' }), { roleId: 'clinical.dm' });
  assert.deepEqual(calls, ['run-1', 'run-2', 'run-1']);
  // 登记绑定未声明岗位 → undefined（不盖章，非学习口径不变）。
  assert.equal(resolver({ ...subject, runId: 'run-3' }), undefined);
});

test('G6：缺证拒绝授权——缺 runId/占位/未知 run/生产缺登记注入/登记抛错/形状非法', () => {
  const resolver = learningRoleResolverOfRegistry(registryOf(), { production: true });
  assert.equal(resolver({ ...subject }), undefined);
  assert.equal(resolver({ ...subject, runId: '' }), undefined);
  assert.equal(resolver({ ...subject, runId: 'scoring' }), undefined);
  // G17（CR02）：生产态未知 run 显式拒绝标记 null（不得回落 undefined 绕过拒绝语义）。
  assert.equal(resolver({ ...subject, runId: 'run-unknown' }), null);
  // 生产缺登记注入 → null（失败关闭）；开发态缺注入 → undefined（流程不变）。
  assert.equal(learningRoleResolverOfRegistry(undefined, { production: true })({ ...subject, runId: 'run-1' }), null);
  assert.equal(learningRoleResolverOfRegistry(undefined)({ ...subject, runId: 'run-1' }), undefined);
  // 登记查询抛错 / 解析形状非法 → null（失败关闭）。
  const throwing = learningRoleResolverOfRegistry(() => { throw new Error('registry down'); }, { production: true });
  assert.equal(throwing({ ...subject, runId: 'run-1' }), null);
  const malformed = learningRoleResolverOfRegistry(() => ({ context: 'not-an-object', role: { roleId: 'r' } }), { production: true });
  assert.equal(malformed({ ...subject, runId: 'run-1' }), null);
});

test('G17（CR02/CR03）：生产声明岗位/版本只与事实比对不填充；operator 不是临床岗；未知 run null / 无 run undefined', () => {
  const facts = {
    runId: 'run-1', actorId: 'u1', projectId: 'p1', orgId: 'acme', region: 'eu',
    kind: 'operator', role: 'clinical.dm', roleVersion: 'v2', evidenceRef: 'grant:u1:run-1',
  };
  const binding = {
    context: { orgId: 'acme', region: 'eu', projectId: 'p1' },
    role: { roleId: 'clinical.dm', roleVersion: 'v2' },
    authorizedFor: facts,
  };
  const production = { production: true };
  const resolver = learningRoleResolverOfRegistry((runId) => (runId === 'run-1' ? binding : undefined), production);
  const base = { ...subject, runId: 'run-1' };
  // 声明岗位/版本与事实一致才解析；返回岗位来自绑定声明并已与事实核对（声明不填充）。
  assert.deepEqual(resolver({ ...base, role: 'clinical.dm', roleVersion: 'v2' }), { roleId: 'clinical.dm', roleVersion: 'v2' });
  assert.equal(resolver({ ...base, role: 'clinical.dbd' }), null);
  assert.equal(resolver({ ...base, roleVersion: 'v1' }), null);
  // operator 是主体种类不是临床岗位：声明 role='operator' 与事实岗位不符 → null。
  assert.equal(resolver({ ...base, role: 'operator' }), null);
  // 非 operator 主体生产态不借 run 岗位（服务委派无受信依据）。
  assert.equal(resolver({ ...base, kind: 'service' }), null);
  // 声明不填充：开发态登记未声明绑定岗位时，即使请求声明岗位也不盖章。
  assert.equal(learningRoleResolverOfRegistry(registryOf())({ ...subject, runId: 'run-3', role: 'clinical.dm', roleVersion: 'v2' }), undefined);
  // 生产未知 run 显式 null；未提供 run、空串与占位仍是普通路径 undefined。
  assert.equal(resolver({ ...subject, runId: 'run-unknown' }), null);
  assert.equal(resolver({ ...subject }), undefined);
  assert.equal(resolver({ ...subject, runId: '' }), undefined);
  assert.equal(resolver({ ...subject, runId: 'scoring' }), undefined);
});

test('G6：跨租户登记不盖章；同实例内租户不符请求自报仍被上层拒绝语义覆盖', () => {
  const resolver = learningRoleResolverOfRegistry(registryOf({
    'run-x': { context: { orgId: 'other', region: 'eu' }, role: { roleId: 'clinical.dm' } },
  }));
  assert.equal(resolver({ ...subject, runId: 'run-x' }), undefined);
  // 缺省租户归一：登记无租户维度 ↔ 主体缺省 'default' 可盖章；显式他租户不可。
  const legacy = learningRoleResolverOfRegistry(() => ({ context: {}, role: { roleId: 'clinical.dm' } }));
  assert.deepEqual(legacy({ actorId: 'u1', kind: 'operator', orgId: '', region: '', runId: 'run-1' }), { roleId: 'clinical.dm' });
  assert.equal(legacy({ ...subject, runId: 'run-1' }), undefined);
});

test('G6：撤回即生效——登记翻转为未命中后同工厂同 run 不再盖章（逐请求解析）', () => {
  let revoked = false;
  const resolver = learningRoleResolverOfRegistry((runId) => (revoked ? undefined : registryOf()(runId)));
  assert.deepEqual(resolver({ ...subject, runId: 'run-1' }), { roleId: 'clinical.dm' });
  revoked = true;
  assert.equal(resolver({ ...subject, runId: 'run-1' }), undefined);
});

test('G6：形状与租户助手——trustedRoleOf/bindingTenantMatches/tenantValueOf 口径不变', () => {
  assert.equal(trustedRoleOf(undefined), undefined);
  assert.equal(trustedRoleOf({ roleId: '' }), null);
  assert.deepEqual(trustedRoleOf({ roleId: 'r', roleVersion: 'v' }), { roleId: 'r', roleVersion: 'v' });
  assert.equal(tenantValueOf(''), 'default');
  assert.equal(tenantValueOf('acme'), 'acme');
  assert.equal(bindingTenantMatches({ orgId: 'acme', region: 'eu' }, { orgId: 'acme', region: 'eu' }), true);
  assert.equal(bindingTenantMatches({ orgId: 'acme', region: 'eu' }, { orgId: 'acme', region: 'us' }), false);
  assert.equal(bindingTenantMatches(undefined, { orgId: 'acme', region: 'eu' }), false);
});
