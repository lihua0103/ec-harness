/** PLT-12 七门准入（发布准门口径）门 → 测试文件 / 证据文件映射。
 *  路径均相对仓库根：tests 是现场要真跑的测试文件；evidence 是既有演练证据（只查存在性，
 *  不读内容字段）。由 scripts/plt-12-admission-evidence.mjs 消费；映射调整只改这里。
 *  七门枚举与判定见 packages/platform-identity/src/enterprise/admission.ts。 */

export const PLT12_GATES = [
  {
    gate: 'identity',
    tests: [
      'packages/platform-identity/tests/assertion.test.ts',
      'packages/platform-identity/tests/issuer.test.ts',
    ],
    evidence: ['evidence/s6/ent-01-tenant-lifecycle-20261213.json'],
    note: '身份断言与签发者；演练证据 ent-01。',
  },
  {
    gate: 'member-revocation',
    tests: [
      'packages/platform-control/tests/fault-injection-revocation.test.ts',
      'packages/platform-identity/tests/revocation-source.test.ts',
      'packages/platform-control/tests/tenant-channel-persistent.test.ts',
    ],
    evidence: ['evidence/s6/idn-03-revocation-20261213.json'],
    note: '证据 idn-03 尚未生成，按证据缺失保持关闭。',
  },
  {
    gate: 'execution-isolation',
    tests: [
      'packages/platform-control/tests/worker-isolation.test.ts',
      'packages/platform-control/tests/execution-domain.test.ts',
    ],
    evidence: [
      'evidence/s6/iso-02-container-pilot-20261213-final2/summary.json',
      'evidence/s6/iso-01-real-host-20261213-rerun/summary.json',
    ],
    note: '容器试点与真机复跑两份演练证据。',
  },
  {
    gate: 'tenant-composite-key',
    tests: ['scripts/storage-contract/rls/registry.test.mjs'],
    evidence: ['evidence/s6/ent-01-tenant-lifecycle-20261213.json'],
    note: 'RLS 负面测试用 storage-contract registry 自测（合成数据，无建库）；证据复用 ent-01。',
  },
  {
    gate: 'service-authentication',
    tests: ['packages/platform-identity/tests/service-identity.test.ts'],
    evidence: [],
    note: '无演练证据文件（evidence 为空，evidenceRef 为空串，产品判定按证据缺失保持关闭）。',
  },
  {
    gate: 'audit',
    tests: [
      'packages/platform-control/tests/audit-integrity.test.ts',
      'packages/platform-control/tests/audit-routes.test.ts',
      'packages/platform-control/tests/audit-wiring.test.ts',
    ],
    evidence: [],
    note: '无演练证据文件（evidence 为空，evidenceRef 为空串，产品判定按证据缺失保持关闭）。',
  },
  {
    gate: 'recovery',
    tests: [
      'packages/platform-control/tests/backup-pg.test.ts',
      'packages/platform-control/tests/guarded-restore.test.ts',
    ],
    evidence: ['evidence/s6/ent-02-06-failover-timing-20261213.json'],
    note: 'backup-pg 连本机真 PG（localhost:5432）；演练证据 ent-02-06 故障切换计时。',
  },
];

/** 每次跑测试 spawn 的限时（毫秒），超时杀掉记失败。 */
export const SPAWN_TIMEOUT_MS = 180_000;
