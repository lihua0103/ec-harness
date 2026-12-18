import test from 'node:test';
import assert from 'node:assert/strict';
import { apply } from '../src/index.js';

test('生产 dm_dvp_knowledge_capture 挡住模型自报租户与项目，引导受控网关，原生服务零调用', async (t) => {
  const old = process.env.NODE_ENV;
  t.after(() => { if (old === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = old; });
  process.env.NODE_ENV = 'production';
  type Tool = { name: string; execute(args: unknown, exec: unknown): Promise<{ code: string; detail: string }> };
  const tools = new Map<string, Tool>();
  let calls = 0;
  apply({
    clinicalKnowledge: {
      registerContribution() {}, registerValidator() {}, registerAgentManifest() {}, importSeeds() {},
      captureSafeAbstract() { calls++; }, templateLatest() { calls++; },
    },
    effect() {}, inject() {}, skills: { register() {} },
    tools: { register(tool: Tool) { tools.set(tool.name, tool); } },
  } as never);
  const capture = tools.get('dm_dvp_knowledge_capture');
  assert.ok(capture);
  const result = await capture.execute({
    directory: '.', diffManifestPath: 'diff/round-diff.json', title: 'Synthetic', topics: ['synthetic'],
    schemaVersion: 1, idempotencyKey: '11111111-1111-4111-8111-111111111111',
    applicability: ['Synthetic only'], method: 'Synthetic method', validationStrategy: 'Synthetic test',
    limitations: ['Synthetic only'], syntheticCases: [{ input: 'a', expected: 'a' }], version: '1.0.0',
    actorId: 'admin', orgId: 'spoof', region: 'spoof', projectId: 'other', sourceCaseId: 'spoof',
  }, { signal: new AbortController().signal });
  assert.equal(result.code, 'KNOWLEDGE_SAFE_CAPTURE_NOT_ALLOWED');
  assert.match(result.detail, /\/learning\/capture-safe/);
  assert.equal(calls, 0);
});
