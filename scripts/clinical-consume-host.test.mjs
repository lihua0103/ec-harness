// 从仓库根执行 node --import ./packages/platform-knowledge/node_modules/tsx/dist/loader.mjs --test scripts/clinical-consume-host.test.mjs
// 真实 Cordis 与工具注册，临时作业文件、合成 HTTP 响应；不连接企业服务或模型。
import assert from 'node:assert/strict';
import test from 'node:test';
import { createRequire } from 'node:module';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { mkdtempSync, writeFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { digest } from '../packages/platform-knowledge/src/schema.ts';
import * as Knowledge from '../packages/platform-knowledge/src/cordis.ts';
const resolve = createRequire(new URL('../packages/platform-knowledge/package.json', import.meta.url)).resolve;
const dependency = name => import(pathToFileURL(resolve(name)).href);
const { Context } = await dependency('@deepseek-ai/cordis');
const { default: Tools } = await dependency('@deepseek-ai/dsh-tools');
const { NativeToolRegistry } = await dependency('@deepseek-ai/dsh-tools/pipeline');
const cases = [
  ['dm-dvp','dm-dvp','dm_dvp_methods','template'],
  ['dm-listing','dm-listing','dm_listing_scenario_methods','manual'],
  ['dm-participants','ec-clinical-dm-participants','pt_viz_methods','channel'],
  ['dm-viz','ec-clinical-dm-viz','dm_viz_methods','selection'],
  ['edc-build','edc-build','edc_build_compile','compile'],
];
for (const [folder, pluginId, tool, topic] of cases) test('G03 单插件远端固定消费与越界拒绝 | ' + folder, async t => {
  const home = mkdtempSync(join(tmpdir(), 'clinical-consume-test-'));
  const old = process.env.DSH_HOME;
  process.env.DSH_HOME = home;
  t.after(() => {
    if (old === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = old;
    rmSync(home, { force:true, recursive:true });
  });
  const tenant = { orgId: 'SYN1', region: 'EU' };
  const context = { ...tenant, pluginId, projectId: 'study' };
  const runId = 'synthetic-run';
  const ref = { knowledgeId: 'synthetic-rule', revision: 1, contentDigest: digest('rule') };
  const records = [ref];
  const snapshotDigest = digest({ context, records });
  const bind = { bindId: 'bind-1', bindDigest: digest('binding'), bindingEpoch: 4, snapshotDigest, total: 1 };
  const job = { runId, ...bind, bindingMode: 'service', context, records, expiresAt: new Date(Date.now()+60000).toISOString() };
  const path = join(home, 'binding.json');
  writeFileSync(path, JSON.stringify(job));
  const item = { ...ref, pluginId, state: 'ACTIVE', scope: 'plugin', method: 'review', preconditions: [], notApplicable: [],
    cardMeta: { appliesTo: { edcFamilies: ['rave'] }, scenarioFamily: 'rule-design' } };
  const page = { items: [item], total: 1, conflicts: [], missingSlots: [], offset: 0, nextOffset: null,
    searchMode: 'PINNED_SNAPSHOT', bind, evidence: { status: 'BOUND', snapshot: { digest: snapshotDigest, total: 1 },
      returned: [{ ...ref, state: 'ACTIVE' }], excluded: [] } };
  const calls = [];
  const server = createServer(async (req,res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    calls.push({ path:req.url, ...JSON.parse(body) });
    res.setHeader('content-type','application/json');
    res.end(JSON.stringify({ok:true, result:page}));
  });
  server.listen(0,'127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const ctx = new Context();
  t.after(() => ctx.fiber.dispose());
  ctx.provide('systemPrompt', { tools: () => () => {} });
  await ctx.plugin(Tools);
  ctx.tools.setRoot(new NativeToolRegistry());
  ctx.provide('skills', { register: () => () => {} });
  ctx.provide('userQuestions', { ask: () => { throw new Error('unexpected'); } });
  const consume = { knowledgePluginId:pluginId, principal:{...tenant,actorId:'worker'},
    baseUrl:'http://127.0.0.1:' + server.address().port };
  await ctx.plugin(Knowledge, { consume, runBindingFile:path });
  const plugin = await import('../plugins/' + folder + '/src/index.ts');
  await ctx.plugin(plugin);
  const port = ctx.get('clinicalKnowledge');
  assert.equal(port.mode,'PINNED_SERVICE');
  for (const method of ['registerContribution','registerAgentManifest','registerValidator','importSeeds','validate','captureSafeAbstract'])
    assert.equal(port[method], undefined);
  assert.ok(ctx.tools.get(tool));
  const prefix = tool.slice(0, tool.indexOf(folder === 'dm-listing' ? 'scenario_methods' : 'methods'));
  for (const name of ['capture','events','validate']) assert.equal(ctx.tools.get(prefix + 'knowledge_' + name), undefined);
  if (folder === 'edc-build') {
    const { reviewConsumerMethods } = await import('../plugins/edc-build/src/review-methods.ts');
    const result = await reviewConsumerMethods(port.review, topic, 'rave');
    assert.equal(result.status,'PINNED');
    assert.equal(result.items[0].knowledgeId, ref.knowledgeId);
  } else {
    const result = await ctx.tools.get(tool).execute({ runId, topic }, { signal: new AbortController().signal });
    assert.equal(result.items?.[0]?.knowledgeId, ref.knowledgeId, JSON.stringify(result));
    assert.equal(result.bind, undefined);
  }
  assert.deepEqual(calls.map(c=>[c.path,c.runId,c.pluginId,c.projectId]), [['/binding/read',runId,pluginId,'study']]);
  const read = (run=runId,scope={pluginId}) => port.searchPinnedForRun(scope,run,{states:['ACTIVE']});
  await assert.rejects(read('foreign'), /KNOWLEDGE_RUN_BINDING_UNAVAILABLE/);
  await assert.rejects(read(runId,{pluginId:'other'}), /KNOWLEDGE_RUN_BINDING_UNAVAILABLE/);
  await assert.rejects(read(runId,{pluginId,projectId:'other'}), /KNOWLEDGE_RUN_BINDING_UNAVAILABLE/);
  assert.equal(calls.length,1);
  bind.bindingEpoch++;
  await assert.rejects(read(), /KNOWLEDGE_RUN_BINDING_UNAVAILABLE/);
  bind.bindingEpoch--;
  item.state = 'CANDIDATE';
  await assert.rejects(read(), /KNOWLEDGE_RUN_BINDING_UNAVAILABLE/);
  item.state = 'ACTIVE';
  const cite = ctx.tools.get('platform_knowledge_cite');
  const reply = JSON.parse(await cite.execute({ runId, refsJson: JSON.stringify(records) }, {}));
  assert.equal(reply.error, 'KNOWLEDGE_CITATION_AUTHORITY_REQUIRED');
  writeFileSync(path, JSON.stringify({...job,runId:'different'}));
  await assert.rejects(read(), /KNOWLEDGE_RUN_BINDING_UNAVAILABLE/);
  assert.equal(calls.length,3);
  assert.ok(!existsSync(join(home,'platform','knowledge.sqlite')));
});
