/** M3/D06 零残留反向回归：控制面知识门禁模块、配置开关与接线已删除。
 *  知识参与只作为事实账本记录，不再作为 Run 完成失败门禁。 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { validateConfig } from '../src/config.js';
import { PlatformControlService } from '../src/service.js';

const srcRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'src');

test('D06 旧门禁模块已删除（knowledge-retrieval-gate / knowledge-capture-gate）', () => {
  for (const rel of ['knowledge-retrieval-gate.ts', 'knowledge-capture-gate.ts']) {
    assert.equal(existsSync(join(srcRoot, rel)), false, `${rel} 必须已删除`);
  }
});

test('D06 配置不再接受 knowledgeRetrievalGate / knowledgeCaptureGate / knowledgeDecisionClosure', () => {
  for (const key of ['knowledgeRetrievalGate', 'knowledgeCaptureGate', 'knowledgeDecisionClosure']) {
    let error: unknown;
    try { validateConfig({ [key]: 'observe' }); } catch (caught) { error = caught; }
    assert.ok(error instanceof Error, `${key} 必须被拒绝`);
    assert.equal((error as { code?: unknown }).code, 'PLATFORM_CONFIG_INVALID');
  }
});

test('D06 场景知识策略不再接受 retrievalGate / captureGate 开关', () => {
  const text = readFileSync(join(srcRoot, 'scenarios', 'scenario-schema.ts'), 'utf8');
  assert.equal(text.includes('retrievalGate'), false);
  assert.equal(text.includes('captureGate'), false);
  const v1 = readFileSync(join(srcRoot, 'scenarios', 'scenarios.v1.ts'), 'utf8');
  assert.equal(v1.includes('retrievalGate'), false);
  assert.equal(v1.includes('captureGate'), false);
});

test('D06 生产装配与完成路径不再引用旧门禁与旧审计事件', () => {
  const proto = PlatformControlService.prototype as unknown as Record<string, unknown>;
  for (const setter of ['setKnowledgeRetrievalGate', 'setKnowledgeCaptureGate', 'setKnowledgeDecisionClosureGate']) {
    assert.equal(proto[setter], undefined, `${setter} 必须已删除`);
  }
  for (const rel of ['service.ts', 'bootstrap.ts', 'config.ts']) {
    const text = readFileSync(join(srcRoot, rel), 'utf8');
    for (const marker of [
      'knowledgeRetrievalGate', 'knowledgeCaptureGate', 'knowledgeDecisionClosure',
      'knowledge-retrieval-gate', 'knowledge-capture-gate',
      'RUN_KNOWLEDGE_RETRIEVAL_GATE', 'RUN_KNOWLEDGE_CAPTURE_GATE', 'RUN_KNOWLEDGE_DECISION_CLOSURE_GATE',
      'enforceKnowledgeDecisionClosureGate', 'enforceKnowledgeRetrievalGate', 'enforceKnowledgeCaptureGate',
    ]) {
      assert.equal(text.includes(marker), false, `${rel} 不得再包含旧门禁标记 ${marker}`);
    }
  }
});
