// L01 发布元数据边界：自由文本 evalReportRef 不是可信引用，发布前失败关闭（不写台账）；
// 只有 digest 形不透明引用被接受。请求侧元数据不得进入发布记录、事件、撤回台账或备份。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { KnowledgeService } from '../src/service.ts';
import { createValidationReceipt } from '../src/validation-protocol.ts';
import { digest } from '../src/schema.ts';
import { receiptChecker, receiptSeed } from './fixtures/safe-receipt-catalogue.mjs';

const marker = 'SYNTHETIC_SENSITIVE_METADATA_778899';

test('L01 request metadata cannot enter events, withdrawal ledger or backup', async t => {
  const root = mkdtempSync(join(tmpdir(), 'safe-metadata-'));
  const service = new KnowledgeService(join(root, 'db.sqlite'), { safetyChecker: receiptChecker });
  t.after(() => { service.close(); rmSync(root, {recursive:true, force:true}); });
  const context = {pluginId:'demo', orgId:'synthetic-org', region:'test'};
  const operator = {...context, actorId:'synthetic-operator', kind:'operator'};
  const record = service.capture(context, receiptSeed('synthetic.metadata'));
  const cases = ['positive','negative','boundary'].map(group => ({id:group,group,input:group,expected:group}));
  service.registerValidator('demo', {id:'synthetic',version:'1',knowledgeIds:[record.knowledgeId],cases,
    coverage:[{knowledgeId:record.knowledgeId,candidateDigest:record.contentDigest,claims:record.claims,
      evidence:[{suiteId:'synthetic',suiteVersion:'1',caseIds:cases.map(c=>c.id)}]}], execute:(_r,c)=>c.input});
  const request = service.createValidationRequestFor(context, record.knowledgeId, record.revision, 'synthetic', 'executor-1');
  const receipt = createValidationReceipt(request, 'executor-1', cases.map(c => ({
    id: c.id, group: c.group, passed: true, actualDigest: digest(c.input), expectedDigest: digest(c.expected),
  })), { exit: { outcome: 'COMPLETED', code: 0 } }); // 内容激活要求真实退出证据
  const applied = service.validateWithReceipt(context, record.knowledgeId, record.revision, request, receipt, ['executor-1']);
  assert.equal(applied.state, 'ACTIVE');
  // 可信引用：必须命中本次已应用的 ACTIVATED 回执摘要，而不是任意 64 位句柄。
  const trustedRef = `sha256:${applied.receiptDigest}`;
  const input = {pluginId:'demo',audience:'synthetic',entries:[{knowledgeId:record.knowledgeId,revision:record.revision}],expectedVersion:0};

  // 自由文本引用：失败关闭，且失败发生在写台账之前（无发布记录、无指针切换）。
  assert.throws(() => service.publishRelease(operator,{...input,evalReportRef:marker}), /RELEASE_EVAL_REF_UNTRUSTED/);
  assert.equal(service.releasesList(operator, {pluginId:'demo'}).length, 0, '被拒发布没有留下记录');
  assert.equal(service.releasePointerInfo(operator, 'demo'), undefined, '被拒发布没有切换指针');

  // 合法的 digest 形不透明引用照常发布（原样引用，不落自由文本）。
  const released = service.publishRelease(operator,{...input,evalReportRef:trustedRef});
  assert.equal(released.release.evalReportRef, trustedRef);
  assert.equal(service.releasesList(operator, {pluginId:'demo'}).length, 1);

  // 撤回/撤销理由是审计字段（操作者显式文本），与请求元数据通道分离；这里用中性合成文本。
  service.withdrawRelease(operator,released.release.releaseId,'Synthetic withdrawal');
  service.setState(context,record.knowledgeId,record.revision,'REVOKED','Synthetic revocation');
  assert.equal(service.get(context,record.knowledgeId).state,'REVOKED');
  service.backup(join(root,'backup.sqlite'));
  for (const file of readdirSync(root)) assert.equal(readFileSync(join(root,file)).includes(Buffer.from(marker)),false,file);
});
