// I18-02 / PLT-12：知识消费的跨区准入端口——未注入端口默认拒绝；显式注入 allow-all 才放行；
// 拒绝时零正文并透出 refusal。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { KnowledgeService } from '../src/index.ts';
import { createAllowAllAdmissionPort, type CrossRegionAdmissionPort } from '../src/residency/admission-port.ts';

type GuardResult = {
  items: readonly unknown[];
  consumptionDenials: readonly unknown[];
  crossRegionRefusal?: string;
};
type GuardCall = (context: unknown, input: unknown, result: unknown) => GuardResult;

const record = { knowledgeId: 'knw-1', revision: 1, state: 'ACTIVE' };
const searchResult = { items: [record], total: 1 };
const context = { pluginId: 'demo', projectId: 'proj', orgId: 'acme', region: 'eu' };
const readInput = {};

function withService(fn: (service: KnowledgeService, guard: GuardCall) => void): void {
  const dir = mkdtempSync(join(tmpdir(), 'knw-admission-'));
  const service = new KnowledgeService(join(dir, 'knowledge.sqlite'));
  try {
    fn(service, (service as unknown as { applyConsumptionGuard: GuardCall }).applyConsumptionGuard.bind(service));
  } finally {
    service.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

test('未注入端口：带 region 的消费默认拒绝，refusal 为稳定原因码', () => {
  withService((_service, guard) => {
    const guarded = guard(context, readInput, searchResult);
    assert.equal(guarded.items.length, 0);
    assert.equal(guarded.consumptionDenials.length, 0);
    assert.equal(guarded.crossRegionRefusal, 'CROSS_REGION_ADMISSION_NOT_CONFIGURED');
  });
});

test('显式注入 allow-all 端口：消费照常返回，端口收到 orgId/region', () => {
  withService((service, guard) => {
    const calls: unknown[] = [];
    service.setCrossRegionAdmission((input) => {
      calls.push(input);
      return createAllowAllAdmissionPort()(input);
    });
    const guarded = guard(context, readInput, searchResult);
    assert.equal(guarded.items.length, 1);
    assert.deepEqual(calls, [{ orgId: 'acme', region: 'eu' }]);
  });
});

test('拒绝端口：整批零正文，refusal 透出', () => {
  withService((service, guard) => {
    const deny: CrossRegionAdmissionPort = () => ({ admitted: false, refusal: 'REGION_NOT_ADMITTED' });
    service.setCrossRegionAdmission(deny);
    const guarded = guard(context, readInput, searchResult);
    assert.equal(guarded.items.length, 0);
    assert.equal(guarded.consumptionDenials.length, 0);
    assert.equal(guarded.crossRegionRefusal, 'REGION_NOT_ADMITTED');
  });
});

test('无 region 上下文：端口不参与判定；setter 传 null 恢复默认拒绝', () => {
  withService((service, guard) => {
    let called = 0;
    service.setCrossRegionAdmission(() => {
      called += 1;
      return { admitted: false, refusal: 'REGION_NOT_ADMITTED' };
    });
    const noRegion = { pluginId: 'demo', projectId: 'proj', orgId: 'acme' };
    assert.equal(guard(noRegion, readInput, searchResult).items.length, 1);
    assert.equal(called, 0);
    service.setCrossRegionAdmission(null);
    const reset = guard(context, readInput, searchResult);
    assert.equal(reset.items.length, 0);
    assert.equal(reset.crossRegionRefusal, 'CROSS_REGION_ADMISSION_NOT_CONFIGURED');
  });
});
