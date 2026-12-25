/** 审核面状态处置（撤回/替代/冲突标记）控制面代理路由：POST /api/knowledge/review/candidates/state
 *  的 PG-free 定向回归。覆盖（本文件只测控制面接线层，不构造 PlatformControlService——
 *  其构造需真 PG，按本轮既有口径由隔离 PG 门禁单独验收）：
 *  - 路由存在与匹配（POST state 命中、GET state 404、超层路径 404）；
 *  - 请求体解析：命令字段与可选 code 逐字透传到服务方法；candidateId/state/reason 防呆 400 且不触达服务；
 *  - 错误透传：服务方法抛出的平台码原样进响应体，不包装不静默；
 *  - 降级映射：KNOWLEDGE_SERVICE_UNAVAILABLE → 503（errorStatus 单元断言）；
 *  - 授权同口径：service.ts 中 setKnowledgeReviewCandidateState 与 acceptKnowledgeCandidate
 *    使用同一 'knowledge.review.accept' 授权动作（静态文本断言，与 round3 的 DDL 文本回归同口径）。
 *  全程合成数据/临时目录，PG-free。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { startWorkbenchServer, errorStatus, type RunningWorkbenchApi } from '../src/http.js';
import { PlatformError } from '../src/registry.js';
import type { PlatformControlService } from '../src/service.js';
import type { Principal } from '../src/policy.js';

const operator: Principal = { actorId: 'user:reviewer', kind: 'operator', orgId: 'acme', region: 'eu' };

interface StateCall {
  principal: Principal;
  input: Record<string, unknown>;
}

/** 记录型服务桩：只实现本路由触达的方法，记录 principal/input 供逐字段断言；failure 注入
 *  用于错误透传断言。真实服务方法体（授权、访问面转发、能力缺席降级）由隔离 PG 门禁覆盖。 */
const stubService = (failure?: () => never) => {
  const calls: StateCall[] = [];
  const service = {
    setKnowledgeReviewCandidateState(principal: Principal, input: Record<string, unknown>) {
      if (failure) failure();
      calls.push({ principal, input });
      return Promise.resolve({ candidateId: input.candidateId, state: input.state, lifecycle: input.state });
    },
  };
  return { service: service as unknown as PlatformControlService, calls };
};

const setup = async (failure?: () => never) => {
  const { service, calls } = stubService(failure);
  const api = await startWorkbenchServer({ service, authenticate: () => operator });
  return { api, calls };
};

const postState = (url: string, body: Record<string, unknown>) =>
  fetch(`${url}/api/knowledge/review/candidates/state`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });

test('state 路由接线：命令字段与可选 code 逐字透传到服务方法，回执原样返回', async () => {
  const { api, calls } = await setup();
  try {
    const res = await postState(api.url, {
      candidateId: 'k-state-1', expectedRevision: 3, state: 'REVOKED',
      reason: '合成数据撤回演练', code: 'DATA-ERR',
    });
    assert.equal(res.status, 200, 'state 路由必须存在且 200（此前 404）');
    assert.deepEqual(await res.json(), { candidateId: 'k-state-1', state: 'REVOKED', lifecycle: 'REVOKED' });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].principal.actorId, 'user:reviewer');
    assert.deepEqual(calls[0].input, {
      candidateId: 'k-state-1', expectedRevision: 3, state: 'REVOKED',
      reason: '合成数据撤回演练', code: 'DATA-ERR',
    });
  } finally {
    await api.close();
  }
});

test('state 不带 code：透传体不含 code 键（可选字段不伪造缺省值）', async () => {
  const { api, calls } = await setup();
  try {
    const res = await postState(api.url, {
      candidateId: 'k-state-2', expectedRevision: 1, state: 'SUPERSEDED', reason: '合成替代',
    });
    assert.equal(res.status, 200);
    assert.deepEqual(calls[0].input, {
      candidateId: 'k-state-2', expectedRevision: 1, state: 'SUPERSEDED', reason: '合成替代',
    });
    assert.equal('code' in calls[0].input, false, '缺省 code 不得伪造空串');
  } finally {
    await api.close();
  }
});

test('state 防呆：candidateId/state/reason 缺失 400 且不触达服务；方法/层级不匹配 404', async () => {
  const { api, calls } = await setup();
  try {
    for (const body of [
      { expectedRevision: 1, state: 'REVOKED', reason: 'x' },
      { candidateId: 'k', expectedRevision: 1, reason: 'x' },
      { candidateId: 'k', expectedRevision: 1, state: 'REVOKED' },
    ]) {
      const res = await postState(api.url, body);
      assert.equal(res.status, 400, `防呆字段缺失必须 400：${JSON.stringify(body)}`);
      assert.equal(((await res.json()) as { code: string }).code, 'REQUEST_JSON_INVALID');
    }
    assert.equal(calls.length, 0, '防呆失败不得触达服务方法');
    const wrongMethod = await fetch(`${api.url}/api/knowledge/review/candidates/state`);
    assert.equal(wrongMethod.status, 404, 'GET state 不得命中该路由');
    const deeper = await postState(`${api.url}/api/knowledge/review/candidates/state/extra`, { candidateId: 'k' });
    assert.equal(deeper.status, 404, '超层路径不得命中该路由');
  } finally {
    await api.close();
  }
});

test('state 错误透传：服务方法抛出的平台码原样进响应，KNOWLEDGE_SERVICE_UNAVAILABLE 映射 503', async () => {
  const failure = (): never => { throw new PlatformError('KNOWLEDGE_REVIEW_NOT_ALLOWED', '该状态不允许此迁移'); };
  const { api, calls } = await setup(failure);
  try {
    const res = await postState(api.url, {
      candidateId: 'k-state-3', expectedRevision: 2, state: 'CONFLICT', reason: '合成冲突标记',
    });
    assert.notEqual(res.status, 200, '知识侧拒绝必须显式失败');
    assert.equal(((await res.json()) as { code: string }).code, 'KNOWLEDGE_REVIEW_NOT_ALLOWED');
    assert.equal(errorStatus(new PlatformError('KNOWLEDGE_SERVICE_UNAVAILABLE', '候选状态处置未装配')), 503,
      '能力缺席显式 503 降级，不静默 404');
  } finally {
    await api.close();
  }
});

test('授权同口径：setKnowledgeReviewCandidateState 与 acceptKnowledgeCandidate 用同一授权动作', () => {
  const source = readFileSync(
    fileURLToPath(new URL('../src/service.ts', import.meta.url)), 'utf8',
  );
  const start = source.indexOf('setKnowledgeReviewCandidateState(');
  assert.notEqual(start, -1, 'service.ts 必须实现 setKnowledgeReviewCandidateState');
  const body = source.slice(start, source.indexOf('\n  /**', start));
  assert.match(body, /authorize\(principal, 'knowledge\.review\.accept'\)/,
    '状态处置必须与 accept 同一 knowledge.review.accept 写授权');
  assert.match(body, /KNOWLEDGE_SERVICE_UNAVAILABLE/,
    '访问面能力缺席必须显式 KNOWLEDGE_SERVICE_UNAVAILABLE，不静默');
});
