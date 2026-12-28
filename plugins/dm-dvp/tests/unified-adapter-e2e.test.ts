/** 合成 E2E（M3/D04）：dm_dvp_methods 经统一知识库适配层读取固定快照；
 *  DVP 与 Listing 在同一发布版本与同一授权下得到同一快照引用（snapshotDigest 一致）；
 *  交付规格关键要求缺失时只可生成草稿（DRAFT_ONLY），与知识检索是否命中无关。全部合成数据。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Context } from '@deepseek-ai/cordis';
import { KnowledgeService, evaluateArtifactDelivery, parseArtifactSpec } from '@ec-clinical/platform-knowledge';
import { apply } from '../src/index.js';

interface Tool {
  execute: (args: unknown, exec: unknown) => Promise<unknown>;
}

function mountTools(service: KnowledgeService): Map<string, Tool> {
  const tools = new Map<string, Tool>();
  const context = {
    clinicalKnowledge: service,
    effect: () => {},
    inject: () => {},
    skills: { register: () => {} },
    tools: { register: (tool: Tool & { name: string }) => { tools.set(tool.name, tool); } },
  };
  apply(context as unknown as Context);
  return tools;
}

test('DVP/Listing 统一适配 E2E：同一发布与授权引用一致；关键要求缺失只出草稿', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dvp-uk-e2e-'));
  const service = new KnowledgeService(join(root, 'knowledge'));
  try {
    const runtime = service.sharedUnifiedRuntime({ orgId: 'default', region: 'default' });
    const dvpEntry = runtime.ingestExperience({
      trigger: 'HUMAN_BETTER_PRACTICE', originPluginId: 'dm-dvp', knowledgeType: 'METHOD',
      scopeCategory: 'GENERAL', knowledgeId: 'dm-dvp.uke2e.firewhen', topics: ['check-trigger-conditions'],
      applicability: { edcFamilies: ['any'], scenarioFamilies: ['dvp.produce'] },
      fiveElements: {
        conclusion: 'firewhen 方言按页区分编程实现页与人工审阅页',
        reason: '两页读者不同，混用方言会造成误判',
        method: '编程页写 fire when 谓词，人读页写字段中文名的人可读逻辑',
        applicability: ['逻辑列按页书写时'],
        counterexample: ['不得把 fire when 方言写进人工审阅页'],
      },
      source: { type: 'HUMAN_EXPERT', pointer: 'review:uke2e-dvp', registeredBy: 'reviewer-1' },
    });
    assert.equal(dvpEntry.status, 'INGESTED');
    const dvpStored = dvpEntry.entry;
    assert.ok(dvpStored);
    const listingEntry = runtime.ingestExperience({
      trigger: 'HUMAN_BETTER_PRACTICE', originPluginId: 'dm-listing', knowledgeType: 'METHOD',
      scopeCategory: 'GENERAL', knowledgeId: 'dm-listing.uke2e.manual', topics: ['manual'],
      applicability: { edcFamilies: ['any'], scenarioFamilies: ['listing.produce'] },
      fiveElements: {
        conclusion: 'Manual Listing 行筛选逻辑按当前需求逐条追溯',
        reason: '行条件与输出列分别解释',
        method: '按当前 spec 解释范围、行逻辑与输出列',
        applicability: ['Manual/Medical 批次交付时'],
        counterexample: ['不得照抄旧项目 Subject/Visit 列'],
      },
      source: { type: 'HUMAN_EXPERT', pointer: 'review:uke2e-listing', registeredBy: 'reviewer-1' },
    });
    assert.equal(listingEntry.status, 'INGESTED');
    const listingStored = listingEntry.entry;
    assert.ok(listingStored);
    runtime.publishRelease();
    runtime.bindTask({ runId: 'run-dvp-e2e', pluginId: 'dm-dvp', scenario: 'dvp.produce', authorizedProjectIds: ['P-E2E'] });
    runtime.bindTask({ runId: 'run-listing-e2e', pluginId: 'dm-listing', scenario: 'listing.produce', authorizedProjectIds: ['P-E2E'] });

    const tools = mountTools(service);
    const methods = tools.get('dm_dvp_methods');
    assert.ok(methods);
    const dvpResult = (await methods.execute({ runId: 'run-dvp-e2e', topic: 'firewhen' }, { signal: new AbortController().signal })) as {
      adapter: string; source: string; releaseVersion: number; snapshotDigest: string;
      items: Array<{ knowledgeId: string; revision: number; contentDigest: string }>;
      snapshotSource: string;
    };
    assert.equal(dvpResult.adapter, 'unified', 'dm_dvp_methods 走统一库适配层');
    assert.equal(dvpResult.snapshotSource, 'run_binding');
    assert.ok(dvpResult.items.some((item) => item.knowledgeId === dvpStored.knowledgeId
      && item.revision === dvpStored.revision && item.contentDigest === dvpStored.contentDigest));

    const listingPage = service.unifiedPluginSearch(
      { pluginId: 'dm-listing', projectId: 'P-E2E', orgId: 'default', region: 'default' },
      'run-listing-e2e',
      { topics: ['manual'], limit: 100 },
    ) as { releaseVersion: number; snapshotDigest: string; items: Array<{ knowledgeId: string }> };
    assert.equal(listingPage.releaseVersion, dvpResult.releaseVersion, '两插件同一发布版本');
    assert.equal(listingPage.snapshotDigest, dvpResult.snapshotDigest, '同一授权与发布下快照引用一致');
    assert.ok(listingPage.items.some((item) => item.knowledgeId === listingStored.knowledgeId));

    // 交付规格：关键要求缺失 → 只可草稿（即使知识检索命中）；齐全 + 校验通过 → 合格。
    const spec = parseArtifactSpec({
      specId: 'dm-dvp.uke2e.delivery', version: '1.0.0',
      requirements: [
        { id: 'rule-table', description: '规则页清单', key: true, kind: 'content' },
        { id: 'visit-matrix', description: '访视矩阵', required: true, kind: 'content' },
      ],
      validatorRefs: [{ id: 'dm-dvp.methods-suite', version: '1.2.0', kind: 'suite' }],
    });
    const draft = evaluateArtifactDelivery(spec, {
      artifact: { presentRequirements: ['visit-matrix'] },
      validatorResults: [{ id: 'dm-dvp.methods-suite', version: '1.2.0', passed: true }],
      businessEvidenceComplete: true,
    });
    assert.equal(draft.status, 'DRAFT_ONLY');
    assert.deepEqual(draft.missingKeyRequirements, ['rule-table']);
    assert.equal(draft.releaseAllowed, false);
    const qualified = evaluateArtifactDelivery(spec, {
      artifact: { presentRequirements: ['rule-table', 'visit-matrix'] },
      validatorResults: [{ id: 'dm-dvp.methods-suite', version: '1.2.0', passed: true }],
      businessEvidenceComplete: true,
    });
    assert.equal(qualified.status, 'QUALIFIED');
    assert.equal(qualified.releaseAllowed, true);
  } finally {
    service.close();
    rmSync(root, { recursive: true, force: true });
  }
});
