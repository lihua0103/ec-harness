/** I18-02 控制面装配：同进程知识服务注入基于 region 表的跨区准入端口。
 *  stub 连接只实现 region_replica_grant 查询所需的 prepare().get()；覆盖同区放行、
 *  无 ACTIVE 授予拒绝（refusal 透出）、ACTIVE 授予放行、远程模式不装配四种情形。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { attachInProcessCrossRegionAdmission } from '../src/bootstrap.js';
import type { PgConnection } from '../src/pg/pg-connection.js';
import type { KnowledgeService } from '@ec-clinical/platform-knowledge/service';
import type { PlatformControlService } from '../src/service.js';

type Port = (input: { orgId?: string; region?: string }) => { admitted: boolean; refusal?: string };

class StubKnowledge {
  port: Port | null | undefined = null;
  setCrossRegionAdmission(port: Port | null | undefined): void {
    this.port = port;
  }
}

const service = { getStorePort: () => ({ db: {} }) } as unknown as PlatformControlService;
const asKnowledge = (stub: StubKnowledge): KnowledgeService => stub as unknown as KnowledgeService;

/** status=null 表示没有授予行。 */
function connWith(status: 'ACTIVE' | 'REVOKED' | null): PgConnection {
  const row = status === null ? undefined : {
    source_region: 'eu', target_region: 'us', data_kind: 'KNOWLEDGE',
    granted_by: 'op', granted_at: '2026-01-01T00:00:00.000Z', status,
    updated_at: '2026-01-01T00:00:00.000Z',
  };
  return { prepare: () => ({ get: () => row }) } as unknown as PgConnection;
}

function portOf(stub: StubKnowledge): Port {
  assert.ok(stub.port);
  return stub.port;
}

test('同区或未声明区域：放行', () => {
  const knowledge = new StubKnowledge();
  assert.equal(
    attachInProcessCrossRegionAdmission(service, asKnowledge(knowledge), { sourceRegion: 'eu', conn: connWith(null) }),
    true,
  );
  assert.deepEqual(portOf(knowledge)({}), { admitted: true });
  assert.deepEqual(portOf(knowledge)({ region: 'eu' }), { admitted: true });
  assert.deepEqual(portOf(knowledge)({ orgId: 'acme', region: 'eu' }), { admitted: true });
});

test('跨区无 ACTIVE 授予：拒绝且 refusal 透出', () => {
  const knowledge = new StubKnowledge();
  attachInProcessCrossRegionAdmission(service, asKnowledge(knowledge), { sourceRegion: 'eu', conn: connWith(null) });
  assert.deepEqual(portOf(knowledge)({ region: 'us' }), { admitted: false, refusal: 'REGION_REPLICA_RIGHT_MISSING' });
});

test('跨区 ACTIVE 授予：放行', () => {
  const knowledge = new StubKnowledge();
  attachInProcessCrossRegionAdmission(service, asKnowledge(knowledge), { sourceRegion: 'eu', conn: connWith('ACTIVE') });
  assert.deepEqual(portOf(knowledge)({ region: 'us' }), { admitted: true });
});

test('远程模式不装配：知识侧端口仍为空', () => {
  const knowledge = new StubKnowledge();
  assert.equal(
    attachInProcessCrossRegionAdmission(service, asKnowledge(knowledge), {
      sourceRegion: 'eu',
      conn: connWith('ACTIVE'),
      remoteServiceConfigured: true,
    }),
    false,
  );
  assert.equal(knowledge.port, null);
});
