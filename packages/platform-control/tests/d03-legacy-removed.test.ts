/** M2/D03 零残留反向回归：旧学习个案投递（sink）、旧复盘/沉淀生产调度（knowledgeReview /
 *  knowledgeCuration）与旧调度模块已退役；配置不再接受这些键、内置场景不再登记、旧投递入口不可达。 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { validateConfig } from '../src/config.js';
import { createBuiltinScenarioRegistry } from '../src/scenarios/scenario-registry.js';
import { PlatformControlService } from '../src/service.js';

const srcRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'src');

test('D03 旧调度/旧投递模块文件已删除（零残留）', () => {
  for (const rel of [
    'learning/review-job.ts',
    'learning/review-dispatch.ts',
    'learning/knowledge-curation-job.ts',
    'learning/knowledge-curation-dispatch.ts',
    'scenarios/knowledge-review.ts',
    'scenarios/knowledge-curation.ts',
    'learning/case-source-event.ts',
  ]) {
    assert.equal(existsSync(join(srcRoot, rel)), false, `${rel} 必须已删除`);
  }
});

test('D03 配置不再接受 knowledgeReview / knowledgeCuration（旧生产调度入口关闭）', () => {
  for (const key of ['knowledgeReview', 'knowledgeCuration']) {
    let error: unknown;
    try { validateConfig({ [key]: { enabled: true } }); } catch (caught) { error = caught; }
    assert.ok(error instanceof Error, `${key} 必须被拒绝`);
    assert.equal((error as { code?: unknown }).code, 'PLATFORM_CONFIG_INVALID', `${key} 拒绝码须为 PLATFORM_CONFIG_INVALID`);
  }
});

test('D03 内置场景注册表不再登记 knowledge-review / knowledge.curate', () => {
  const registry = createBuiltinScenarioRegistry();
  assert.equal(registry.has('knowledge-review'), false);
  assert.equal(registry.has('knowledge.curate'), false);
});

test('D03 旧投递入口不可达：无 sink setter，生产装配不再出现旧投递与旧调度调用', () => {
  assert.equal((PlatformControlService.prototype as unknown as Record<string, unknown>).setKnowledgeCaptureSink, undefined);
  for (const rel of ['learning/knowledge-capture.ts', 'bootstrap.ts', 'cordis.ts']) {
    const text = readFileSync(join(srcRoot, rel), 'utf8');
    for (const marker of ['setKnowledgeCaptureSink', 'knowledgeCaptureSink', 'captureFromProjection', 'learningCaseOpen(']) {
      assert.equal(text.includes(marker), false, `${rel} 不得再包含旧投递入口 ${marker}`);
    }
    for (const marker of ["'./learning/review-job", "'./learning/review-dispatch", 'knowledge-curation-job', 'knowledge-curation-dispatch']) {
      assert.equal(text.includes(marker), false, `${rel} 不得再引用旧调度模块 ${marker}`);
    }
  }
});
