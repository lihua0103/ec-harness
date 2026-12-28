/** D06 反向回归：控制面知识检索/沉淀/决策点闭合门禁开关已删除。
 *  旧 knowledgeRetrievalGate / knowledgeCaptureGate / knowledgeDecisionClosure 配置键不再被接受，
 *  服务不再保留对应 setter（旧学习个案 sink 上下文已随 M2/D03 删除）。 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { validateConfig } from '../src/config.js';
import { PlatformControlService } from '../src/service.js';

test('D06 三个旧知识门禁配置键均按未知配置键拒绝', () => {
  for (const key of ['knowledgeRetrievalGate', 'knowledgeCaptureGate', 'knowledgeDecisionClosure']) {
    let error: unknown;
    try {
      validateConfig({ [key]: 'observe' });
    } catch (caught) {
      error = caught;
    }
    assert.ok(error instanceof Error, `${key} 必须被拒绝`);
    assert.equal((error as { code?: unknown }).code, 'PLATFORM_CONFIG_INVALID', `${key} 拒绝码须为 PLATFORM_CONFIG_INVALID`);
    assert.match(error.message, new RegExp(key));
  }
});

test('D06 服务不再保留旧门禁 setter', () => {
  const proto = PlatformControlService.prototype as unknown as Record<string, unknown>;
  for (const setter of ['setKnowledgeRetrievalGate', 'setKnowledgeCaptureGate', 'setKnowledgeDecisionClosureGate']) {
    assert.equal(proto[setter], undefined, `${setter} 必须已删除`);
  }
});
