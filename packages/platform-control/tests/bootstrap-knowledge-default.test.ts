/** 回归（2026-12-13 契约裁定）：KNOWLEDGE_PG_URL 是基础集群 URL，快照源按「知识库存储路径 → 库名」
 *  规则派生知识门面库（ecpknw_<sha256(绝对路径)前8>_<pid>，镜像 platform-knowledge pg/bootstrap）。
 *  未显式配置 knowledgeStorePath 时用规范路径 DSH_HOME/platform/knowledge.sqlite 作派生身份——
 *  与同进程 KnowledgeService(同路径) 命中同一门面库，快照源如实绑定 ACTIVE 知识；全程不落 SQLite 文件。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { captureSyntheticSeed } from './synthetic-seed.js';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PlatformControlService, type RunExecutor, type RunLaunch } from '../src/service.js';
import { configureControlService } from '../src/bootstrap.js';
import { KnowledgeService } from '@ec-clinical/platform-knowledge';
import { createApprovedAbstractionChecker, type SafeSeed } from '@ec-clinical/platform-knowledge/safety';
import type { Principal } from '../src/policy.js';
import { draft } from './helpers.js';
import { requireIsolatedPg } from './isolated-pg-config.js';

const validatorPrincipal = { actorId: 'exec:bootstrap-default', kind: 'validator' as const };
const operator: Principal = { actorId: 'session:bootstrap-default', kind: 'operator', orgId: 'acme', region: 'eu' };

// PG 契约（2026-12-13）：知识门面库由 KnowledgeService(路径派生) 建库灌 schema，基础集群解析与
// platform-knowledge pg/bootstrap.ts 一致；控制面快照源按同一集群 URL + 同一派生规则命中同一库。
// 基址只认隔离守卫校验过的本轮实例（缺本轮标志或不一致在模块加载时直接抛错，绝无共享回退）。
const knowledgePgUrl = requireIsolatedPg().url;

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

test('默认配置经规范路径派生知识门面库：快照源与知识服务同库口径（不落 SQLite 文件）', async () => {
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
    const captured = captureSyntheticSeed(knowledge, context, safeSeed('acme.method'));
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
    // 文件版快照只读口已删：用知识服务自身的 ACTIVE 检索证明库内确有 1 条（absent 不是假阴性）。
    assert.equal(
      knowledge.search({ pluginId: 'kn-p', projectId: 'SYN-001', orgId: 'acme', region: 'eu' }).items.length, 1);

    configureControlService(service, { knowledgeScope: { mode: 'enterprise', orgId: 'acme', region: 'eu' }, knowledgePgUrl });
    // PG 契约：未显式配置 knowledgeStorePath 时用规范路径（DSH_HOME/platform/knowledge.sqlite）
    // 作派生身份——与上面 KnowledgeService(同一路径) 命中同一门面库，快照源如实绑定 ACTIVE 知识。
    service.setKnowledgeBindingPolicy('development-double');
    service.registerApp(knowledgeDraft(), operator);
    service.setDefaultRelease('kn-app', '1.0.0', { expectedRevision: null }, operator);
    const work = service.createWork(
      { projectId: 'SYN-001', appId: 'kn-app', appVersion: '1.0.0', title: 't' },
      operator,
    );
    const run = service.createWorkRun(work.workId, {}, operator);
    assert.ok(run.knowledge !== undefined, '规范路径派生同一门面库：默认配置与知识服务同库口径，快照如实绑定');
  } finally {
    service.close();
    knowledge.close();
    if (previousHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = previousHome;
    await rm(root, { recursive: true, force: true });
  }
});
