// EL-08/CR02+CR06 自检：学习 HTTP 面岗位核实——请求体自报 roleId/roleVersion 未经服务端来源核实
// 一律 KNOWLEDGE_SCOPE_ESCALATION；核实一致或受信来源单独给出岗位时按服务端值盖章；
// 无岗位请求不受影响（正常可信写入不破坏）。CR06：盖章来源为逐请求解析的绑定租户匹配结果，
// 异租户主体不盖章、其自报岗位仍被拒。G7：G2 请求 runId 透传、G3 无受信岗位不盖章/严禁自授。
// 纯函数级 + 本地回环真实 HTTP 自检：不读库、不发外网、不连 PG。
import test from 'node:test';
import assert from 'node:assert/strict';
import { request as httpRequest } from 'node:http';
import { contextFrom, createKnowledgeServiceServer } from '../src/http.ts';
import { learningRoleResolverOfRegistry, learningRunAuthorizationOfRegistry } from '../src/retrieval/learning-role-resolver.ts';
import { resolveTrustedRole, authorizeAndNarrow } from '../src/retrieval/trusted-role.ts';

const principal = { actorId: 'u1', kind: 'operator', orgId: 'acme', region: 'eu' };
const body = (context) => ({ context });
const hook = (role) => ({ resolveTrustedLearningRole: () => role });

const httpJson = (port, method, path, payloadBody) => new Promise((resolve, reject) => {
  const payload = payloadBody === undefined ? undefined : Buffer.from(JSON.stringify(payloadBody));
  const req = httpRequest({
    host: '127.0.0.1', port, method, path, headers: {
      ...(payload !== undefined ? { 'content-type': 'application/json', 'content-length': String(payload.length) } : {}),
      connection: 'close',
    },
  }, (res) => {
    const chunks = [];
    res.on('data', (chunk) => chunks.push(chunk));
    res.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8');
      let json;
      try { json = JSON.parse(text); } catch { json = undefined; }
      resolve({ status: res.statusCode, json });
    });
  });
  req.on('error', reject);
  if (payload !== undefined) req.write(payload);
  req.end();
});

const withServer = async (options, run) => {
  const priorNodeEnv = process.env.NODE_ENV;
  process.env.NODE_ENV = 'test';
  let server;
  try {
    server = createKnowledgeServiceServer(options);
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    const address = server.address();
    return await run(address.port);
  } finally {
    if (server) {
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(() => resolve()));
    }
    if (priorNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = priorNodeEnv;
  }
};

test('CR02：未配置核实来源时请求体自报 roleId/roleVersion 一律 KNOWLEDGE_SCOPE_ESCALATION', () => {
  assert.throws(() => contextFrom(principal, body({ pluginId: 'p', roleId: 'clinical.dm' })), /KNOWLEDGE_SCOPE_ESCALATION/);
  assert.throws(() => contextFrom(principal, body({ pluginId: 'p', roleVersion: 'v2' })), /KNOWLEDGE_SCOPE_ESCALATION/);
});

test('CR02：自报与受信值一致才写入；不符拒绝；受信版本缺省时自报版本无法核实也拒绝', () => {
  const options = hook({ roleId: 'clinical.dm', roleVersion: 'v2' });
  const ok = contextFrom(principal, body({ pluginId: 'p', roleId: 'clinical.dm', roleVersion: 'v2' }), options);
  assert.equal(ok.roleId, 'clinical.dm');
  assert.equal(ok.roleVersion, 'v2');
  assert.throws(() => contextFrom(principal, body({ pluginId: 'p', roleId: 'clinical.admin' }), options), /KNOWLEDGE_SCOPE_ESCALATION/);
  assert.throws(() => contextFrom(principal, body({ pluginId: 'p', roleId: 'clinical.dm', roleVersion: 'v1' }), options), /KNOWLEDGE_SCOPE_ESCALATION/);
  const versionless = hook({ roleId: 'clinical.dm' });
  assert.throws(() => contextFrom(principal, body({ pluginId: 'p', roleVersion: 'v2' }), versionless), /KNOWLEDGE_SCOPE_ESCALATION/);
});

test('CR02：受信来源单独给出岗位时盖章（服务端来源，非自报）；非法形状视为未核实', () => {
  const stamped = contextFrom(principal, body({ pluginId: 'p' }), hook({ roleId: 'clinical.dm', roleVersion: 'v2' }));
  assert.equal(stamped.roleId, 'clinical.dm');
  assert.equal(stamped.roleVersion, 'v2');
  assert.throws(() => contextFrom(principal, body({ pluginId: 'p', roleId: 'clinical.dm' }), hook({ roleId: '' })), /KNOWLEDGE_SCOPE_ESCALATION/);
  assert.throws(() => contextFrom(principal, body({ pluginId: 'p', roleId: 'clinical.dm' }), hook(null)), /KNOWLEDGE_SCOPE_ESCALATION/);
});

test('CR02：无岗位请求不受影响（正常可信写入不破坏，租户仍取主体）', () => {
  const plain = contextFrom(principal, body({ pluginId: 'p', projectId: 'prj' }));
  assert.equal(plain.roleId, undefined);
  assert.equal(plain.roleVersion, undefined);
  assert.equal(plain.orgId, 'acme');
  assert.equal(plain.region, 'eu');
  assert.throws(() => contextFrom(principal, body({ pluginId: 'p', orgId: 'other' })), /KNOWLEDGE_SCOPE_ESCALATION/);
});

test('CR06（G6）：单工厂+同一实例权威登记接线 contextFrom——按请求 runId 异岗各归各', () => {
  // 同一实例权威登记：两 run 异岗（run-1=dm/v2，run-2=dbd/v3）；未知 run 不在登记。
  const registry = (runId) => ({
    'run-1': { context: { orgId: 'acme', region: 'eu' }, role: { roleId: 'clinical.dm', roleVersion: 'v2' } },
    'run-2': { context: { orgId: 'acme', region: 'eu' }, role: { roleId: 'clinical.dbd', roleVersion: 'v3' } },
  }[runId]);
  const options = { resolveTrustedLearningRole: learningRoleResolverOfRegistry(registry) };
  const acme = { actorId: 'u1', kind: 'operator', orgId: 'acme', region: 'eu' };
  const other = { actorId: 'u9', kind: 'operator', orgId: 'other', region: 'eu' };
  const write = (runId, extra = {}) => contextFrom(acme, { runId, context: { pluginId: 'p', ...extra } }, options);
  // 同主体同租户两 run 异岗交错：run-1 → dm/v2，run-2 → dbd/v3，再 run-1 → dm/v2（无缓存串岗）。
  assert.deepEqual([write('run-1').roleId, write('run-2').roleId, write('run-1').roleId], ['clinical.dm', 'clinical.dbd', 'clinical.dm']);
  assert.equal(write('run-1').roleVersion, 'v2');
  assert.equal(write('run-2').roleVersion, 'v3');
  // 自报与受信一致放行；未知 run 无受信盖章 → 自报岗位 KNOWLEDGE_SCOPE_ESCALATION。
  assert.equal(write('run-1', { roleId: 'clinical.dm', roleVersion: 'v2' }).roleId, 'clinical.dm');
  assert.throws(() => write('run-unknown', { roleId: 'clinical.dm' }), /KNOWLEDGE_SCOPE_ESCALATION/);
  // 请求缺 runId → 无受信盖章 → 自报岗位拒绝；普通非学习请求（无 run 无岗位）不受影响。
  assert.throws(() => contextFrom(acme, body({ pluginId: 'p', roleId: 'clinical.dm' }), options), /KNOWLEDGE_SCOPE_ESCALATION/);
  const plain = contextFrom(acme, body({ pluginId: 'p', projectId: 'prj' }), options);
  assert.equal(plain.roleId, undefined);
  // 异主体（跨租户）：登记不属其租户不盖章 → 自报拒绝。
  assert.throws(() => contextFrom(other, { runId: 'run-1', context: { pluginId: 'p', roleId: 'clinical.dm' } }, options), /KNOWLEDGE_SCOPE_ESCALATION/);
  // sourceRunId 形状（captureSafeAbstract 等）同样作为请求 run 查找键。
  const viaSource = contextFrom(acme, { sourceRunId: 'run-2', context: { pluginId: 'p' } }, options);
  assert.equal(viaSource.roleId, 'clinical.dbd');
});

test('G2（G7）：contextFrom 把请求 runId 传入受信岗位解析器（body.runId/sourceRunId/input.sourceRunId/缺省）', () => {
  const seen = [];
  const options = {
    resolveTrustedLearningRole: (request) => {
      seen.push(request);
      return undefined;
    },
  };
  contextFrom(principal, { runId: 'run-1', context: { pluginId: 'p' } }, options);
  contextFrom(principal, { sourceRunId: 'run-2', context: { pluginId: 'p' } }, options);
  contextFrom(principal, { input: { sourceRunId: 'run-3' }, context: { pluginId: 'p' } }, options);
  contextFrom(principal, body({ pluginId: 'p' }), options);
  assert.deepEqual(seen.map((request) => request.runId), ['run-1', 'run-2', 'run-3', undefined]);
  // runId 只是登记查找键：缺 run/占位 scoring 不盖章，自报岗位仍被拒。
  const withRole = learningRoleResolverOfRegistry(() => ({
    context: { orgId: 'acme', region: 'eu' },
    role: { roleId: 'clinical.dm' },
  }));
  assert.equal(
    withRole({ actorId: 'u1', kind: 'operator', orgId: 'acme', region: 'eu', runId: 'scoring' }),
    undefined,
  );
  assert.equal(withRole({ actorId: 'u1', kind: 'operator', orgId: 'acme', region: 'eu' }), undefined);
});

test('G3（G7）：非企业绑定无 role（权威登记未给岗位）→ 不盖章且自报岗位拒绝，严禁自授', () => {
  // 控制面 knowledge-binding.ts:130-147 非企业路径现返回无 role 的绑定形状：PK 侧必须失败关闭。
  const nonEnterprise = () => ({
    context: { orgId: 'acme', region: 'eu' },
    snapshotDigest: 'digest',
    records: [],
  });
  const options = { resolveTrustedLearningRole: learningRoleResolverOfRegistry(nonEnterprise) };
  assert.throws(
    () => contextFrom(principal, { runId: 'run-1', context: { pluginId: 'p', roleId: 'clinical.dm' } }, options),
    /KNOWLEDGE_SCOPE_ESCALATION/,
  );
  const unstamped = contextFrom(principal, { runId: 'run-1', context: { pluginId: 'p' } }, options);
  assert.equal(unstamped.roleId, undefined);
  assert.equal(unstamped.roleVersion, undefined);
  // 生产缺登记注入 → 失败关闭（null）；开发态缺注入 → 不盖章（undefined），均不硬编码 authorized。
  assert.equal(
    learningRoleResolverOfRegistry(undefined, { production: true })({
      actorId: 'u1', kind: 'operator', orgId: 'acme', region: 'eu', runId: 'run-1',
    }),
    null,
  );
  assert.equal(
    learningRoleResolverOfRegistry(undefined)({
      actorId: 'u1', kind: 'operator', orgId: 'acme', region: 'eu', runId: 'run-1',
    }),
    undefined,
  );
});

test('G3（G7）：无受信岗位授予时上下文 authorized=false，authorizeAndNarrow 拒绝（无自授）', () => {
  const { context } = resolveTrustedRole({
    binding: { orgId: 'acme', region: 'eu', projectId: 'p1', roleId: 'clinical.dm' },
  });
  assert.equal(context.authorized, false);
  assert.throws(
    () => authorizeAndNarrow({ context, candidateEntries: [], env: {} }),
    /KNOWLEDGE_AUTH_REQUIRED/,
  );
});

test('G10/G14（CR03/CR01+CR04）：生产态运行授权事实覆盖同一人/域/项目/运行/岗位与版本——同项目他人借岗被拒，缺证/错岗/错域拒', () => {
  const base = {
    context: { orgId: 'acme', region: 'eu', projectId: 'p1' },
    role: { roleId: 'clinical.dm', roleVersion: 'v2' },
  };
  // 服务端独立持久授权事实（固定证据，不由请求派生）：run-1 只授权 u1 → clinical.dm@v2。
  // 注：真实 service.runAuthorizationOf 端口尚未接入，这里只验证解析契约（正例为接缝单测）。
  const serverFacts = {
    runId: 'run-1', actorId: 'u1', projectId: 'p1', orgId: 'acme', region: 'eu',
    kind: 'operator', role: 'clinical.dm', roleVersion: 'v2', evidenceRef: 'grant:u1:run-1',
  };
  const registry = (runId) => (runId === 'run-1' ? { ...base, authorizedFor: serverFacts } : undefined);
  const options = { resolveTrustedLearningRole: learningRoleResolverOfRegistry(registry, { production: true }) };
  // 事实覆盖同一主体/域/项目/运行/岗位版本 → 按事实确认的岗位盖章。
  assert.deepEqual(
    contextFrom(principal, { runId: 'run-1', context: { pluginId: 'p', projectId: 'p1' } }, options),
    { pluginId: 'p', projectId: 'p1', roleId: 'clinical.dm', roleVersion: 'v2', orgId: 'acme', region: 'eu' },
  );
  // 同项目同租户他人：事实只覆盖 u1，u9 借 run-1 岗位被拒（AC 同项目他人 run 不可借岗）。
  const other = { actorId: 'u9', kind: 'operator', orgId: 'acme', region: 'eu' };
  assert.throws(
    () => contextFrom(other, { runId: 'run-1', context: { pluginId: 'p', roleId: 'clinical.dm' } }, options),
    /KNOWLEDGE_SCOPE_ESCALATION/,
  );
  // G17（CR02）：解析 null 显式拒绝——无自报也必须拒，不得吞成不盖章放行。
  assert.throws(
    () => contextFrom(other, { runId: 'run-1', context: { pluginId: 'p' } }, options),
    /KNOWLEDGE_SCOPE_ESCALATION/,
  );
  // 异项目、异域（org/region）请求：事实与主体不符 → 不盖章、自报拒。
  for (const actor of [
    principal,
    { actorId: 'u1', kind: 'operator', orgId: 'other', region: 'eu' },
    { actorId: 'u1', kind: 'operator', orgId: 'acme', region: 'us' },
  ]) {
    assert.throws(
      () => contextFrom(actor, { runId: 'run-1', context: { pluginId: 'p', projectId: 'p2', roleId: 'clinical.dm' } }, options),
      /KNOWLEDGE_SCOPE_ESCALATION/,
    );
  }
  // 非 operator（可信服务委派无受信依据）→ 生产拒，不借 run 岗位。
  const service = { actorId: 'u1', kind: 'service', orgId: 'acme', region: 'eu' };
  assert.throws(
    () => contextFrom(service, { runId: 'run-1', context: { pluginId: 'p', roleId: 'clinical.dm' } }, options),
    /KNOWLEDGE_SCOPE_ESCALATION/,
  );
  assert.throws(
    () => contextFrom(service, { runId: 'run-1', context: { pluginId: 'p', projectId: 'p1' } }, options),
    /KNOWLEDGE_SCOPE_ESCALATION/,
  );
  // 登记缺 authorizedFor（缺独立持久授权事实）→ 生产失败关闭拒。
  const noFacts = { resolveTrustedLearningRole: learningRoleResolverOfRegistry(() => base, { production: true }) };
  assert.throws(
    () => contextFrom(principal, { runId: 'run-1', context: { pluginId: 'p', roleId: 'clinical.dm' } }, noFacts),
    /KNOWLEDGE_SCOPE_ESCALATION/,
  );
  // 缺岗位 / 缺版本 / 缺证据引用 / 错运行 / 错域 / 错项目 / 与绑定声明岗位或版本不符 → 一律拒。
  for (const broken of [
    { ...serverFacts, role: undefined },
    { ...serverFacts, role: '' },
    { ...serverFacts, roleVersion: undefined },
    { ...serverFacts, evidenceRef: undefined },
    { ...serverFacts, runId: 'run-2' },
    { ...serverFacts, orgId: 'other' },
    { ...serverFacts, orgId: undefined },
    { ...serverFacts, region: 'us' },
    { ...serverFacts, projectId: 'p2' },
    { ...serverFacts, role: 'clinical.dbd' },
    { ...serverFacts, roleVersion: 'v1' },
  ]) {
    const bad = { resolveTrustedLearningRole: learningRoleResolverOfRegistry(() => ({ ...base, authorizedFor: broken }), { production: true }) };
    assert.throws(
      () => contextFrom(principal, { runId: 'run-1', context: { pluginId: 'p', projectId: 'p1' } }, bad),
      /KNOWLEDGE_SCOPE_ESCALATION/,
    );
    assert.throws(
      () => contextFrom(principal, { runId: 'run-1', context: { pluginId: 'p', roleId: 'clinical.dm' } }, bad),
      /KNOWLEDGE_SCOPE_ESCALATION/,
    );
  }
  // 请求声明岗位/版本只与事实比对、不作来源：声明不符 → 拒。
  const resolver = learningRoleResolverOfRegistry(registry, { production: true });
  assert.equal(resolver({ ...principal, runId: 'run-1', projectId: 'p1', role: 'clinical.dbd' }), null);
  assert.equal(resolver({ ...principal, runId: 'run-1', projectId: 'p1', role: 'clinical.dm', roleVersion: 'v1' }), null);
  assert.equal(resolver({ ...principal, runId: 'run-1', projectId: 'p1', role: 'clinical.dm', roleVersion: 'v2' })?.roleId, 'clinical.dm');
});

test('G10/G14（CR03/CR01+CR04）：激活上下文运行授权核对——同项目他人/缺证/缺岗/错域/错项目/错岗一律拒', () => {
  const facts = {
    runId: 'run-1', actorId: 'u1', projectId: 'p1', orgId: 'acme', region: 'eu',
    kind: 'operator', role: 'clinical.dm', roleVersion: 'v2', evidenceRef: 'grant:u1:run-1',
  };
  const context = { orgId: 'acme', region: 'eu', projectId: 'p1' };
  const authOf = (authorizedFor) =>
    learningRunAuthorizationOfRegistry(
      (runId) => (runId === 'run-1' ? { context, ...(authorizedFor !== undefined ? { authorizedFor } : {}) } : undefined),
      { production: true },
    );
  const request = { actorId: 'u1', kind: 'operator', orgId: 'acme', region: 'eu', knowledgeId: 'knw-1', runId: 'run-1' };
  assert.equal(authOf(facts)(request), true);
  // 同项目他人借 run 岗位 → 拒。
  assert.equal(authOf(facts)({ ...request, actorId: 'u9' }), false);
  // 异域 / 非 operator → 拒。
  assert.equal(authOf(facts)({ ...request, orgId: 'other' }), false);
  assert.equal(authOf(facts)({ ...request, region: 'us' }), false);
  assert.equal(authOf(facts)({ ...request, kind: 'service' }), false);
  // 缺证 / 缺岗 / 缺版本 / 缺证据引用 / 错运行 / 错项目 → 拒。
  assert.equal(authOf(undefined)(request), false);
  assert.equal(authOf({ ...facts, role: undefined })(request), false);
  assert.equal(authOf({ ...facts, role: '' })(request), false);
  assert.equal(authOf({ ...facts, roleVersion: undefined })(request), false);
  assert.equal(authOf({ ...facts, evidenceRef: undefined })(request), false);
  assert.equal(authOf({ ...facts, runId: 'run-2' })(request), false);
  assert.equal(authOf({ ...facts, projectId: 'p2' })(request), false);
  assert.equal(authOf({ ...facts, actorId: 'u2' })(request), false);
  // 登记绑定声明岗位与事实岗位/版本不符 → 拒（不得以绑定顶层 role 自证）。
  const declaredRoleMismatch = learningRunAuthorizationOfRegistry(() => ({
    context, role: { roleId: 'clinical.dbd', roleVersion: 'v2' }, authorizedFor: facts,
  }), { production: true });
  assert.equal(declaredRoleMismatch(request), false);
  const declaredVersionMismatch = learningRunAuthorizationOfRegistry(() => ({
    context, role: { roleId: 'clinical.dm', roleVersion: 'v1' }, authorizedFor: facts,
  }), { production: true });
  assert.equal(declaredVersionMismatch(request), false);
  assert.equal(
    learningRunAuthorizationOfRegistry(() => ({ context }), { production: true })(request),
    false,
  );
});

test('G16（CR01）：生产态缺授权事实/未知 run 显式拒（null），未提供 Run 的普通路径仍 undefined', () => {
  const production = { production: true };
  const request = { actorId: 'u1', kind: 'operator', orgId: 'acme', region: 'eu', runId: 'run-1' };
  // 生产态登记未命中/无授权事实/非对象 → null（显式拒绝标记），不得回落 undefined 绕过。
  assert.equal(learningRoleResolverOfRegistry(() => undefined, production)(request), null);
  assert.equal(learningRoleResolverOfRegistry(() => null, production)(request), null);
  assert.equal(learningRoleResolverOfRegistry(() => 'bad', production)(request), null);
  assert.equal(learningRoleResolverOfRegistry(undefined, production)(request), null);
  // 开发态保持不盖章（undefined）。
  assert.equal(learningRoleResolverOfRegistry(() => undefined)(request), undefined);
  // 未提供可用 runId（普通非学习路径）生产/开发都保持 undefined，不误拒普通调用。
  const noRun = { actorId: 'u1', kind: 'operator', orgId: 'acme', region: 'eu' };
  assert.equal(learningRoleResolverOfRegistry(() => undefined, production)(noRun), undefined);
  assert.equal(learningRoleResolverOfRegistry(() => undefined, production)({ ...request, runId: '' }), undefined);
  assert.equal(learningRoleResolverOfRegistry(() => undefined, production)({ ...request, runId: 'scoring' }), undefined);
  // 激活链路生产态缺登记/缺事实一律 false（显式拒）。
  const activationRequest = { actorId: 'u1', kind: 'operator', orgId: 'acme', region: 'eu', knowledgeId: 'knw-1', runId: 'run-1' };
  assert.equal(learningRunAuthorizationOfRegistry(() => undefined, production)(activationRequest), false);
  assert.equal(learningRunAuthorizationOfRegistry(undefined, production)(activationRequest), false);
  // G17（CR02）：contextFrom 收到 null 必须传递显式拒绝（403 语义）——无自报也不得吞成 undefined。
  const options = { resolveTrustedLearningRole: learningRoleResolverOfRegistry(() => undefined, production) };
  assert.throws(
    () => contextFrom(principal, { runId: 'run-1', context: { pluginId: 'p', roleId: 'clinical.dm' } }, options),
    /KNOWLEDGE_SCOPE_ESCALATION/,
  );
  assert.throws(
    () => contextFrom(principal, { runId: 'run-1', context: { pluginId: 'p' } }, options),
    /KNOWLEDGE_SCOPE_ESCALATION/,
  );
  // 未提供 run 的普通路径与开发态兼容保持不误拒；开发态自报岗位仍拒。
  assert.equal(contextFrom(principal, { context: { pluginId: 'p' } }, options).roleId, undefined);
  const devOptions = { resolveTrustedLearningRole: learningRoleResolverOfRegistry(() => undefined) };
  assert.equal(contextFrom(principal, { runId: 'run-1', context: { pluginId: 'p' } }, devOptions).roleId, undefined);
  assert.throws(
    () => contextFrom(principal, { runId: 'run-1', context: { pluginId: 'p', roleId: 'clinical.dm' } }, devOptions),
    /KNOWLEDGE_SCOPE_ESCALATION/,
  );
});

test('G17（CR02/CR03）：contextFrom 显式拒绝传递——null/错岗错版本/解析异常均拒，无 run 普通路径不误拒', () => {
  const serverFacts = {
    runId: 'run-1', actorId: 'u1', projectId: 'p1', orgId: 'acme', region: 'eu',
    kind: 'operator', role: 'clinical.dm', roleVersion: 'v2', evidenceRef: 'grant:u1:run-1',
  };
  const base = {
    context: { orgId: 'acme', region: 'eu', projectId: 'p1' },
    role: { roleId: 'clinical.dm', roleVersion: 'v2' },
  };
  const production = { production: true };
  const registry = (runId) => (runId === 'run-1' ? { ...base, authorizedFor: serverFacts } : undefined);
  const options = { resolveTrustedLearningRole: learningRoleResolverOfRegistry(registry, production) };
  // 正例：声明岗位/版本与事实一致 → 盖章来自服务端事实（声明不填充）。
  const ok = contextFrom(principal, {
    runId: 'run-1',
    context: { pluginId: 'p', projectId: 'p1', roleId: 'clinical.dm', roleVersion: 'v2' },
  }, options);
  assert.deepEqual([ok.roleId, ok.roleVersion], ['clinical.dm', 'v2']);
  // 错岗 / 错版本 / operator（不是临床岗位）→ 解析 null → 显式拒绝。
  assert.throws(
    () => contextFrom(principal, { runId: 'run-1', context: { pluginId: 'p', roleId: 'clinical.dbd' } }, options),
    /KNOWLEDGE_SCOPE_ESCALATION/,
  );
  assert.throws(
    () => contextFrom(principal, { runId: 'run-1', context: { pluginId: 'p', roleVersion: 'v1' } }, options),
    /KNOWLEDGE_SCOPE_ESCALATION/,
  );
  assert.throws(
    () => contextFrom(principal, { runId: 'run-1', context: { pluginId: 'p', roleId: 'operator' } }, options),
    /KNOWLEDGE_SCOPE_ESCALATION/,
  );
  // 解析异常（登记抛错）→ null → 无自报也拒。
  const throwing = {
    resolveTrustedLearningRole: learningRoleResolverOfRegistry(() => { throw new Error('registry down'); }, production),
  };
  assert.throws(
    () => contextFrom(principal, { runId: 'run-1', context: { pluginId: 'p' } }, throwing),
    /KNOWLEDGE_SCOPE_ESCALATION/,
  );
  // 无 run 普通路径（含生产）不误拒、不盖章；自报岗位仍拒。
  assert.equal(contextFrom(principal, { context: { pluginId: 'p' } }, options).roleId, undefined);
  assert.throws(
    () => contextFrom(principal, { context: { pluginId: 'p', roleId: 'clinical.dm' } }, options),
    /KNOWLEDGE_SCOPE_ESCALATION/,
  );
});

test('G17（CR02）：真实 HTTP 无自报——生产解析显式拒（null/异常）返回 403 不吞；无 run 普通路径 200', async () => {
  let serviceCalls = 0;
  const service = { learningCaseProjects: () => { serviceCalls += 1; return []; } };
  const auth = () => principal;
  const production = { production: true };
  // 未知 run：生产解析返回 null，无自报也 403，服务不被调用。
  await withServer({
    service, authenticator: auth,
    resolveTrustedLearningRole: learningRoleResolverOfRegistry(() => undefined, production),
  }, async (port) => {
    const res = await httpJson(port, 'POST', '/learning/cases/projects', {
      runId: 'run-unknown', context: { pluginId: 'p' },
    });
    assert.equal(res.status, 403);
    assert.equal(res.json.error, 'KNOWLEDGE_SCOPE_ESCALATION');
    assert.equal(serviceCalls, 0);
    // 无 run 普通路径不误拒。
    const plain = await httpJson(port, 'POST', '/learning/cases/projects', { context: { pluginId: 'p' } });
    assert.equal(plain.status, 200);
    assert.equal(serviceCalls, 1);
  });
  // 解析异常（登记抛错）→ 403。
  await withServer({
    service, authenticator: auth,
    resolveTrustedLearningRole: learningRoleResolverOfRegistry(() => { throw new Error('registry down'); }, production),
  }, async (port) => {
    const res = await httpJson(port, 'POST', '/learning/cases/projects', {
      runId: 'run-1', context: { pluginId: 'p' },
    });
    assert.equal(res.status, 403);
    assert.equal(res.json.error, 'KNOWLEDGE_SCOPE_ESCALATION');
  });
  // 开发态兼容：dev resolver 未命中不误拒（200）；自报岗位仍拒（403）。
  await withServer({
    service, authenticator: auth,
    resolveTrustedLearningRole: learningRoleResolverOfRegistry(() => undefined),
  }, async (port) => {
    const plain = await httpJson(port, 'POST', '/learning/cases/projects', {
      runId: 'run-unknown', context: { pluginId: 'p' },
    });
    assert.equal(plain.status, 200);
    const forged = await httpJson(port, 'POST', '/learning/cases/projects', {
      runId: 'run-unknown', context: { pluginId: 'p', roleId: 'clinical.dm' },
    });
    assert.equal(forged.status, 403);
    assert.equal(forged.json.error, 'KNOWLEDGE_SCOPE_ESCALATION');
  });
});

test('G17（CR02）：真实 HTTP 决策端——解析 null/异常显式拒 403，不转 undefined；有效岗位透传', async () => {
  const production = { production: true };
  const auth = () => principal;
  const facts = {
    runId: 'run-1', actorId: 'u1', projectId: 'p1', orgId: 'acme', region: 'eu',
    kind: 'operator', role: 'clinical.dm', roleVersion: 'v2', evidenceRef: 'grant:u1:run-1',
  };
  const registry = (runId) => (runId === 'run-1' ? {
    context: { orgId: 'acme', region: 'eu', projectId: 'p1' },
    role: { roleId: 'clinical.dm', roleVersion: 'v2' },
    authorizedFor: facts,
  } : undefined);
  const seen = [];
  const service = { decisionEvidenceSubmitV1: (_p, _body, opts) => { seen.push(opts); return { accepted: true }; } };
  await withServer({
    service, authenticator: auth,
    resolveTrustedLearningRole: learningRoleResolverOfRegistry(registry, production),
  }, async (port) => {
    // 未知 run：resolver 返回 null → 403（不得转成 undefined 交给服务端吞掉拒绝）。
    const bad = await httpJson(port, 'POST', '/knowledge/decision-evidence', { runId: 'run-unknown' });
    assert.equal(bad.status, 403);
    assert.equal(bad.json.error, 'KNOWLEDGE_SCOPE_ESCALATION');
    assert.equal(seen.length, 0);
    // 有效运行授权：岗位取服务端事实并透传。
    const good = await httpJson(port, 'POST', '/knowledge/decision-evidence', { runId: 'run-1' });
    assert.equal(good.status, 200);
    assert.deepEqual(seen, [{ trustedRole: 'clinical.dm' }]);
  });
  // 解析异常 → 403。
  await withServer({
    service, authenticator: auth,
    resolveTrustedLearningRole: learningRoleResolverOfRegistry(() => { throw new Error('registry down'); }, production),
  }, async (port) => {
    const res = await httpJson(port, 'POST', '/knowledge/decision-evidence', { runId: 'run-1' });
    assert.equal(res.status, 403);
    assert.equal(res.json.error, 'KNOWLEDGE_SCOPE_ESCALATION');
  });
});

test('G17（T6/CR02）：真实 HTTP 激活上下文——伪造域查询拒绝；项目只取可信 Run 绑定；授权漂移拒', async () => {
  const queries = [];
  const base = {
    authenticator: () => principal,
    authorizeActivationRun: () => true,
    service: { activationRunProject: () => 'proj-trusted' },
    learningActivationContext: (input) => {
      queries.push(input);
      return { knowledgeId: input.knowledgeId, runId: input.runId, revokedHistory: [], activePatterns: [] };
    },
  };
  await withServer(base, async (port) => {
    // 查询串伪造 projectId/orgId/region → 输入非法，查询端口不运行。
    for (const forged of ['projectId=proj-hijack', 'orgId=other', 'region=us']) {
      const res = await httpJson(port, 'GET', `/knowledge/feedback/activation-context?knowledgeId=knw-1&runId=run-1&${forged}`);
      assert.equal(res.status, 400);
      assert.equal(res.json.error, 'ACTIVATION_CONTEXT_INPUT_INVALID');
    }
    assert.equal(queries.length, 0);
    // 合法查询：projectId 只来自服务端可信 Run 绑定解析。
    const ok = await httpJson(port, 'GET', '/knowledge/feedback/activation-context?knowledgeId=knw-1&runId=run-1');
    assert.equal(ok.status, 200);
    assert.deepEqual(queries, [{ knowledgeId: 'knw-1', runId: 'run-1', orgId: 'acme', region: 'eu', projectId: 'proj-trusted' }]);
  });
  // 授权漂移：授权核对通过但可信 Run 绑定解析拒绝（撤回/变更）→ 400，不查询。
  const driftedQueries = [];
  await withServer({
    ...base,
    service: { activationRunProject: () => { throw new Error('ACTIVATION_CONTEXT_RUN_UNAUTHORIZED'); } },
    learningActivationContext: (input) => { driftedQueries.push(input); return {}; },
  }, async (port) => {
    const res = await httpJson(port, 'GET', '/knowledge/feedback/activation-context?knowledgeId=knw-1&runId=run-1');
    assert.equal(res.status, 400);
    assert.equal(res.json.error, 'ACTIVATION_CONTEXT_RUN_UNAUTHORIZED');
    assert.equal(driftedQueries.length, 0);
  });
  // 生产授权核对接线：未知 run → 400；授权事实齐全 → 200 且项目来自可信绑定。
  const facts = {
    runId: 'run-1', actorId: 'u1', projectId: 'proj-trusted', orgId: 'acme', region: 'eu',
    kind: 'operator', role: 'clinical.dm', roleVersion: 'v2', evidenceRef: 'grant:u1:run-1',
  };
  const registry = (runId) => (runId === 'run-1' ? {
    context: { orgId: 'acme', region: 'eu', projectId: 'proj-trusted' },
    role: { roleId: 'clinical.dm', roleVersion: 'v2' },
    authorizedFor: facts,
  } : undefined);
  const prodQueries = [];
  await withServer({
    authenticator: () => principal,
    authorizeActivationRun: learningRunAuthorizationOfRegistry(registry, { production: true }),
    service: {
      activationRunProject: ({ runId }) => {
        const resolved = registry(runId);
        if (!resolved) throw new Error('ACTIVATION_CONTEXT_RUN_UNAUTHORIZED');
        return resolved.context.projectId;
      },
    },
    learningActivationContext: (input) => {
      prodQueries.push(input);
      return { knowledgeId: input.knowledgeId, runId: input.runId, revokedHistory: [], activePatterns: [] };
    },
  }, async (port) => {
    const bad = await httpJson(port, 'GET', '/knowledge/feedback/activation-context?knowledgeId=knw-1&runId=run-2');
    assert.equal(bad.status, 400);
    assert.equal(bad.json.error, 'ACTIVATION_CONTEXT_RUN_UNAUTHORIZED');
    const good = await httpJson(port, 'GET', '/knowledge/feedback/activation-context?knowledgeId=knw-1&runId=run-1');
    assert.equal(good.status, 200);
    assert.equal(prodQueries.length, 1);
    assert.equal(prodQueries[0].projectId, 'proj-trusted');
  });
});

test('G18（CR）：保留既有非学习 400——snapshot/binding/receipt 越权拒绝仍为 400，学习面与决策端仍 403', async () => {
  const service = {
    learningCaseProjects: () => [],
    decisionEvidenceSubmitV1: () => ({ accepted: true }),
  };
  // 非学习路由自报/越权：KNOWLEDGE_SCOPE_ESCALATION 保持既有 400。
  await withServer({ service, authenticator: () => principal }, async (port) => {
    for (const [path, payload] of [
      ['/snapshot/resolve', { pluginId: 'p', orgId: 'other' }],
      ['/binding/bind', { orgId: 'acme', pluginId: 'p' }],
      ['/binding/read', { pluginId: 'p', orgId: 'other' }],
      ['/binding/read-by-bind', { pluginId: 'p', orgId: 'other' }],
      ['/receipt/issue', { pluginId: 'p', orgId: 'acme' }],
      ['/receipt/apply', { orgId: 'acme' }],
    ]) {
      const res = await httpJson(port, 'POST', path, payload);
      assert.equal(res.status, 400, `${path} 非学习越权保持 400`);
      assert.equal(res.json.error, 'KNOWLEDGE_SCOPE_ESCALATION');
    }
  });
  // 学习面岗位显式拒绝仍 403（不吞 null）；决策端 null 仍 403。
  const production = { production: true };
  await withServer({
    service, authenticator: () => principal,
    resolveTrustedLearningRole: learningRoleResolverOfRegistry(() => undefined, production),
  }, async (port) => {
    const learning = await httpJson(port, 'POST', '/learning/cases/projects', {
      runId: 'run-unknown', context: { pluginId: 'p' },
    });
    assert.equal(learning.status, 403);
    assert.equal(learning.json.error, 'KNOWLEDGE_SCOPE_ESCALATION');
    const decision = await httpJson(port, 'POST', '/knowledge/decision-evidence', { runId: 'run-unknown' });
    assert.equal(decision.status, 403);
    assert.equal(decision.json.error, 'KNOWLEDGE_SCOPE_ESCALATION');
  });
});
