/** E5 覆盖矩阵的不可达回归（TC-API-C-15）：知识权威服务不可达是部署降级（503
 *  KNOWLEDGE_SERVICE_UNAVAILABLE），不得落 500 PLATFORM_OPERATION_FAILED。
 *  知识访问层（platform-knowledge/src/access.ts）在 fetch 失败时抛 `KNOWLEDGE_SERVICE_UNAVAILABLE`；
 *  这里用同形错误注入，且 coverageFacts 定义为**原型方法**——控制面必须经实例调用，
 *  解构后单独调用会丢 this 抛 TypeError 而落 500（真实缺陷路径）。
 *  对照：ISSUE_FILTER_REQUIRED 仍映射 400，证明既有映射未被改坏。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PlatformControlService } from '../src/service.js';
import { startWorkbenchServer, type RunningWorkbenchApi } from '../src/http.js';
import type { Principal } from '../src/policy.js';
import type { KnowledgeAccess } from '@ec-clinical/platform-knowledge/access';

const operator: Principal = { actorId: 'session:coverage-matrix-unavailable', kind: 'operator' };

/** 与知识访问层同形的失败面。
 *  关键：失败要经由 this 完成（真实读取 this.transport 再抛），这样「解构后调用丢 this」
 *  才会暴露成 TypeError 而非照样抛对——否则测试对本次真实缺陷是假阴性。 */
class UnreachableKnowledgeAccess {
  private readonly transport = { fail: 'KNOWLEDGE_SERVICE_UNAVAILABLE' as const };
  async coverageFacts(): Promise<never> {
    throw new Error(this.transport.fail);
  }
  async projectProfile(): Promise<never> {
    throw new Error(this.transport.fail);
  }
}

const call = async (api: RunningWorkbenchApi, method: string, path: string) => {
  const response = await fetch(`${api.url}${path}`, { method });
  const text = await response.text();
  return { status: response.status, body: text ? JSON.parse(text) : null };
};

test('E5：知识服务不可达时覆盖矩阵返回 503 而不是 500', async () => {
  const root = await mkdtemp(join(tmpdir(), 'platform-coverage-unavailable-'));
  const service = new PlatformControlService(join(root, 'control.sqlite'));
  service.setKnowledgeAccess(new UnreachableKnowledgeAccess() as unknown as KnowledgeAccess);
  const api = await startWorkbenchServer({ service, authenticate: () => operator });
  try {
    const response = await call(api, 'GET', '/api/coverage-matrix');
    assert.notEqual(response.status, 500, `不可达不应落 500：${JSON.stringify(response.body)}`);
    assert.equal(response.status, 503);
    assert.equal(response.body.ok, false);
    assert.equal(response.body.code, 'KNOWLEDGE_SERVICE_UNAVAILABLE');
  } finally {
    await api.close();
    service.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('对照：ISSUE_FILTER_REQUIRED 仍映射 400（既有映射未被改坏）', async () => {
  const root = await mkdtemp(join(tmpdir(), 'platform-coverage-unavailable-'));
  const service = new PlatformControlService(join(root, 'control.sqlite'));
  const api = await startWorkbenchServer({ service, authenticate: () => operator });
  try {
    const response = await call(api, 'GET', '/api/issues');
    assert.equal(response.status, 400);
    assert.equal(response.body.code, 'ISSUE_FILTER_REQUIRED');
  } finally {
    await api.close();
    service.close();
    await rm(root, { recursive: true, force: true });
  }
});
