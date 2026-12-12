/** 回归：未显式配置 knowledgeStorePath 时，bootstrap 不得把知识快照源默认落到
 *  DSH_HOME/platform/knowledge.sqlite。夹具在旧默认位置放一条 ACTIVE 记录：若默认路径仍生效，
 *  development-double 绑定就会命中它；现在必须保持未绑定（absent）。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PlatformControlService, type RunExecutor, type RunLaunch } from '../src/service.js';
import { configureControlService } from '../src/bootstrap.js';
import { readSnapshot } from '@ec-clinical/platform-knowledge/snapshot-readonly';
import { KnowledgeService } from '@ec-clinical/platform-knowledge';
import { createApprovedAbstractionChecker, type SafeSeed } from '@ec-clinical/platform-knowledge/safety';
import type { Principal } from '../src/policy.js';
import { draft } from './helpers.js';

const validatorPrincipal = { actorId: 'exec:bootstrap-default', kind: 'validator' as const };
const operator: Principal = { actorId: 'session:bootstrap-default', kind: 'operator', orgId: 'acme', region: 'eu' };

const safeSeed = (id: string): SafeSeed => ({
  knowledgeId: id,
  topics: ['row-logic'],
  cardMeta: null,
  abstraction: {
    applicability: ['Bootstrap default-path synthetic fixture'],
    method: 'Mark each synthetic duplicate member by an explicit key without filtering other rows.',
    validationStrategy: 'narrow claim',
    limitations: ['Synthetic only; no project or clinical claim.'],
    syntheticCases: [{ input: 'A,A,B', expected: 'true,true,false' }],
    version: '1.0.0',
  },
});

function knowledgeDraft(id = 'kn-app'): ReturnType<typeof draft> {
  const base = draft(id);
  return { ...base, descriptor: { ...base.descriptor, knowledgePluginId: 'kn-p' } };
}

class IdleExecutor implements RunExecutor {
  readonly kind = 'idle';
  async dispatch(input: { launchId?: string; fencingToken?: number }): Promise<RunLaunch> {
    return {
      launchId: input.launchId ?? 'launch-idle',
      fencingToken: input.fencingToken ?? 1,
      process: { pid: process.pid, identity: 'test-instance', mode: 'in-process' },
    };
  }
  async cancel(): Promise<boolean> {
    return true;
  }
}

test('默认配置不再把知识快照源落到 DSH_HOME/platform/knowledge.sqlite', async () => {
  const root = await mkdtemp(join(tmpdir(), 'bootstrap-knowledge-default-'));
  const previousHome = process.env.DSH_HOME;
  process.env.DSH_HOME = root;
  const knowledgePath = join(root, 'platform', 'knowledge.sqlite');
  const knowledge = new KnowledgeService(knowledgePath, {
    safetyChecker: createApprovedAbstractionChecker([{
      abstraction: safeSeed('acme').abstraction,
      topics: safeSeed('acme').topics,
    }]),
  });
  const service = new PlatformControlService(join(root, 'control.sqlite'), new IdleExecutor());
  try {
    const context = { pluginId: 'kn-p', orgId: 'acme', region: 'eu' };
    const captured = knowledge.capture(context, safeSeed('acme.method'));
    assert.ok(captured.claims?.length, 'capture must expose the abstraction claim');
    knowledge.registerValidator('kn-p', {
      id: 'suite-acme', version: '1', knowledgeIds: ['acme.method'],
      coverage: [{ knowledgeId: 'acme.method', candidateDigest: captured.contentDigest, claims: [...captured.claims] }],
      cases: [
        { id: 'pos', group: 'positive', input: 1, expected: 1 },
        { id: 'neg', group: 'negative', input: 2, expected: 2 },
        { id: 'bnd', group: 'boundary', input: 3, expected: 3 },
      ],
      execute: async (_r, c) => c.input,
    });
    const receipt = await knowledge.validate(context, 'acme.method', captured.revision, 'suite-acme', validatorPrincipal);
    assert.equal(receipt.state, 'ACTIVE');
    // 旧默认位置确实可绑定——证明下面的 absent 不是“库为空”导致的假阴性。
    assert.equal(readSnapshot(knowledgePath, { pluginId: 'kn-p', projectId: 'SYN-001', orgId: 'acme', region: 'eu' })?.total, 1);

    configureControlService(service, { knowledgeScope: { mode: 'enterprise', orgId: 'acme', region: 'eu' } });
    // 模拟显式选择文件口但没给路径（旧代码会用默认路径兜底）；现在必须如实未绑定。
    service.setKnowledgeBindingPolicy('development-double');
    service.registerApp(knowledgeDraft(), operator);
    service.setDefaultRelease('kn-app', '1.0.0', { expectedRevision: null }, operator);
    const work = service.createWork(
      { projectId: 'SYN-001', appId: 'kn-app', appVersion: '1.0.0', title: 't' },
      operator,
    );
    const run = service.createWorkRun(work.workId, {}, operator);
    assert.equal(run.knowledge, undefined, '未显式配置路径时不得回落到 knowledge.sqlite');
  } finally {
    service.close();
    knowledge.close();
    if (previousHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = previousHome;
    await rm(root, { recursive: true, force: true });
  }
});
