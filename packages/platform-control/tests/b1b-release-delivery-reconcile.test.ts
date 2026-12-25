/** 批次 1b：REL-02 / DLV-01 / DLV-02 / QCP-05 / RUN-03 的生产接线验收。
 *
 *  这些用例只打真实服务入口（approveRelease / sealDeliveryPackage / 终态收口），不直接调纯函数：
 *  - REL-02：已批准受众范围内批准成功即自动置默认指针（A2），范围外只记 BLOCKED 审计；
 *  - DLV-01：同名交付再次封存产出新版本并替代仍存活的旧包，旧包仍可下载（历史标记）；
 *  - DLV-02：受监管发布须由具名签署人签署，档位回执落库并带独立性依据；
 *  - QCP-05：确定性回执必须绑定当前制品修订与测试集，签署意图必须指向本次发布；
 *  - RUN-03：UNKNOWN 终态收口直接调真实对账端口，证据不足如实记缺口审计（转 A1）。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  PlatformControlService,
  type RunExecutor,
  type RunLaunch,
  type RunOutcome,
} from '../src/service.js';
import { PlatformStore } from '../src/store.js';
import { PlatformError } from '../src/registry.js';
import type { Principal } from '../src/policy.js';
import { createScenarioRegistry } from '../src/scenarios/scenario-registry.js';
import { parseScenario, type Scenario } from '../src/scenarios/scenario-schema.js';
import type { ReleaseTierConfig } from '../src/config-autonomy.js';
import { draft, withDescriptor } from './helpers.js';

/** 开发+合成、不受监管、租户上限 A2：配合声明独立复核的场景，档位判定为 A2 可自动放行。 */
const developmentSyntheticA2: ReleaseTierConfig = {
  environment: 'development',
  dataClass: 'synthetic',
  regulated: false,
  tenantCap: 'A2',
  signingRulesKnown: true,
};

/** 生产+真实数据、不受监管、租户上限 A2 但战绩缺省 false：档位判定为 A1 不可自动放行。 */
const productionRealA1: ReleaseTierConfig = {
  environment: 'production',
  dataClass: 'real',
  regulated: false,
  tenantCap: 'A2',
  signingRulesKnown: true,
};

/** 场景声明了独立复核岗位（与编写岗位不同岗）：放行判定的独立性按 human-review 成立。 */
const reviewedScenario = (appId: string): Scenario => parseScenario({
  id: 'scenario.rel02',
  apps: [appId],
  inputArtifacts: ['case'],
  deliverables: ['report'],
  defaultFormation: 'single-direct',
  requiredRoles: ['clinical.dm'],
  riskLevel: 'D20',
  coauthorStructure: {
    leadAuthor: { roleId: 'clinical.dm', section: '统计' },
    contributions: [{ section: '统计', contributorRoles: ['clinical.stat'], degradable: false }],
    independentReview: { roleId: 'clinical.qa' },
  },
  verification: { status: 'pending' },
});

const operator: Principal = { actorId: 'session:registrar', kind: 'operator' };
const approver: Principal = { actorId: 'session:approver', kind: 'operator' };
const supervisor: Principal = { actorId: 'service:b1b', kind: 'service' };
const isPlatformError = (code: string) => (error: unknown) =>
  error instanceof PlatformError && error.code === code;

class OutcomeExecutor implements RunExecutor {
  readonly kind = 'b1b-outcome';
  constructor(private readonly outcome: RunOutcome) {}
  async dispatch(input: { launchId?: string; fencingToken?: number }): Promise<RunLaunch> {
    return {
      launchId: input.launchId ?? 'launch-b1b',
      fencingToken: input.fencingToken ?? 1,
      outcome: Promise.resolve(this.outcome),
    };
  }
  async cancel(): Promise<boolean> {
    return true;
  }
}

const waitForTerminal = async (service: PlatformControlService, runId: string): Promise<string> => {
  for (let attempt = 0; attempt < 300; attempt++) {
    const state = service.getRun(runId, operator).snapshot.state;
    if (['SUCCEEDED', 'FAILED', 'CANCELLED', 'UNKNOWN'].includes(state)) return state;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error('run did not reach a terminal state');
};

const succeededWithArtifacts = async (dir: string): Promise<RunOutcome> => {
  const artifacts = [] as NonNullable<RunOutcome['artifacts']>;
  for (const [name, content] of [['listing.xlsx', 'A,G,nh,po'], ['checks.md', '# checks']] as const) {
    const sourcePath = join(dir, name);
    await writeFile(sourcePath, content);
    artifacts.push({
      name,
      digest: createHash('sha256').update(content).digest('hex'),
      bytes: Buffer.byteLength(content),
      sourcePath,
    });
  }
  return {
    status: 'succeeded',
    exitProven: true,
    cleanedUp: true,
    finishReason: 'completed',
    descendantsDone: true,
    consumedThrough: 1,
    artifacts,
  };
};

const auditedActions = (service: PlatformControlService): string[] =>
  service.audit(0, 100, operator).items.map((item) => item.action);

test('REL-02: approving inside the approved audience auto-sets the default pointer without a manual step', async () => {
  const root = await mkdtemp(join(tmpdir(), 'b1b-rel02-'));
  const registry = createScenarioRegistry({ roleExists: () => true });
  const scenario = reviewedScenario('listing');
  registry.register(scenario, { purpose: 'evaluation' });
  const service = new PlatformControlService(join(root, 'control.sqlite'), new OutcomeExecutor({
    status: 'succeeded', exitProven: true, cleanedUp: true,
  }), undefined, {
    requireArtifacts: false,
    // C-04：自动置指针以放行档位判定为准——A2（可自动放行）才置指针。
    releaseTier: developmentSyntheticA2,
    scenarios: registry,
    releasePointerPolicy: { autoPromote: true, approvedScopes: ['default'] },
  });
  try {
    service.registerApp(withDescriptor(draft(), { defaultScenario: scenario.id }), operator);
    assert.equal(service.defaultRelease('listing', operator), null, 'no pointer before approval');
    const app = service.listApps('ACTIVE', operator).find((item) => item.appId === 'listing');
    assert.ok(app);
    service.approveRelease({ appId: 'listing', appVersion: '1.0.0', releaseDigest: app.releaseDigest }, approver);
    const pointer = service.defaultRelease('listing', operator);
    assert.ok(pointer, 'approved release is usable without any manual default-pointer call');
    assert.equal(pointer.appVersion, '1.0.0');
    assert.equal(pointer.updatedBy, 'platform-control');
    assert.ok(auditedActions(service).includes('APP_DEFAULT_RELEASE_AUTO_PROMOTED'));
  } finally {
    service.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('REL-02: an audience outside the approved scope keeps the manual A1 path and records a blocked alarm', async () => {
  const root = await mkdtemp(join(tmpdir(), 'b1b-rel02-out-'));
  const service = new PlatformControlService(join(root, 'control.sqlite'), new OutcomeExecutor({
    status: 'succeeded', exitProven: true, cleanedUp: true,
  }), undefined, {
    requireArtifacts: false,
    releasePointerPolicy: { autoPromote: true, approvedScopes: ['prod-only'] },
  });
  try {
    service.registerApp(draft(), operator);
    const app = service.listApps('ACTIVE', operator).find((item) => item.appId === 'listing');
    assert.ok(app);
    service.approveRelease({ appId: 'listing', appVersion: '1.0.0', releaseDigest: app.releaseDigest }, approver);
    assert.equal(service.defaultRelease('listing', operator), null, 'outside the approved scope nothing is promoted');
    const actions = auditedActions(service);
    assert.ok(actions.includes('APP_DEFAULT_RELEASE_AUTO_PROMOTE_BLOCKED'), 'refusal is recorded as an alarm');
    assert.ok(!actions.includes('APP_DEFAULT_RELEASE_AUTO_PROMOTED'));
  } finally {
    service.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('C-04: an A1 admission (no independent QC) never auto-sets the default pointer, alarm is recorded', async () => {
  const root = await mkdtemp(join(tmpdir(), 'b1b-rel02-a1-'));
  // 生产+真实、无独立 QC 场景声明：档位判定 A1（autoReleasable=false），即使受众范围已批准。
  const service = new PlatformControlService(join(root, 'control.sqlite'), new OutcomeExecutor({
    status: 'succeeded', exitProven: true, cleanedUp: true,
  }), undefined, {
    requireArtifacts: false,
    releaseTier: productionRealA1,
    releasePointerPolicy: { autoPromote: true, approvedScopes: ['default'] },
  });
  try {
    service.registerApp(draft(), operator);
    const app = service.listApps('ACTIVE', operator).find((item) => item.appId === 'listing');
    assert.ok(app);
    service.approveRelease({ appId: 'listing', appVersion: '1.0.0', releaseDigest: app.releaseDigest }, approver);
    assert.equal(service.defaultRelease('listing', operator), null, 'an A1 admission is never auto-promoted');
    const actions = auditedActions(service);
    assert.ok(actions.includes('APP_DEFAULT_RELEASE_AUTO_PROMOTE_BLOCKED'), 'blocked alarm carries the admission refusal');
    assert.ok(!actions.includes('APP_DEFAULT_RELEASE_AUTO_PROMOTED'));
    // 批准本身照常生效：A1 只挡自动置指针，不挡人工批准。
    assert.ok(actions.includes('APP_RELEASE_APPROVED'));
  } finally {
    service.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('C-04: with no release admission configured, auto-promote stays off and the alarm says so', async () => {
  const root = await mkdtemp(join(tmpdir(), 'b1b-rel02-noad-'));
  const service = new PlatformControlService(join(root, 'control.sqlite'), new OutcomeExecutor({
    status: 'succeeded', exitProven: true, cleanedUp: true,
  }), undefined, {
    requireArtifacts: false,
    releasePointerPolicy: { autoPromote: true, approvedScopes: ['default'] },
  });
  try {
    service.registerApp(draft(), operator);
    const app = service.listApps('ACTIVE', operator).find((item) => item.appId === 'listing');
    assert.ok(app);
    service.approveRelease({ appId: 'listing', appVersion: '1.0.0', releaseDigest: app.releaseDigest }, approver);
    // 未配置放行准入时档位未知：不自动置指针（fail-closed），由人工走 setDefaultRelease。
    assert.equal(service.defaultRelease('listing', operator), null);
    const actions = auditedActions(service);
    assert.ok(actions.includes('APP_DEFAULT_RELEASE_AUTO_PROMOTE_BLOCKED'));
    assert.ok(!actions.includes('APP_DEFAULT_RELEASE_AUTO_PROMOTED'));
  } finally {
    service.close();
    await rm(root, { recursive: true, force: true });
  }
});

const deliverySetup = async () => {
  const root = await mkdtemp(join(tmpdir(), 'b1b-dlv-'));
  const filesDir = join(root, 'worker-out');
  await mkdir(filesDir, { recursive: true });
  const service = new PlatformControlService(
    join(root, 'control.sqlite'),
    new OutcomeExecutor(await succeededWithArtifacts(filesDir)),
    undefined,
    { requireArtifacts: true },
  );
  service.registerApp(draft(), operator);
  service.setDefaultRelease('listing', '1.0.0', { expectedRevision: null }, operator);
  const work = service.createWork(
    { projectId: 'SYN-002', appId: 'listing', appVersion: '1.0.0', title: '版本化交付' },
    operator,
  );
  const run = service.createWorkRun(work.workId, { goal: '产出交付物' }, operator);
  await service.dispatchRun(run.runId, run.snapshot.revision, supervisor);
  await waitForTerminal(service, run.runId);
  return { root, service, work, run };
};

test('DLV-01: re-sealing a same-name delivery yields a new version and supersedes the live predecessor', async () => {
  const { root, service, work, run } = await deliverySetup();
  try {
    const first = service.sealDeliveryPackage(work.workId, { runId: run.runId }, operator);
    assert.equal(first.version, 1);
    const second = service.sealDeliveryPackage(work.workId, { runId: run.runId }, operator);
    assert.equal(second.version, 2, 'same artifact-name set is the same delivery and bumps the version');
    const history = service.deliveryPackagesForWork(work.workId, 0, 10, operator);
    assert.equal(history.total, 2);
    const predecessor = history.items.find((item) => item.packageId === first.packageId);
    assert.ok(predecessor);
    assert.equal(predecessor.state, 'SUPERSEDED');
    assert.equal(predecessor.supersededBy, second.packageId);
    assert.equal(predecessor.revision, first.revision + 1, 'the migration is revision-guarded');
    assert.deepEqual(service.deliveryPackageDownloadVerdict(first.packageId, operator), {
      packageId: first.packageId,
      historical: true,
    });
    assert.deepEqual(service.deliveryPackageDownloadVerdict(second.packageId, operator), {
      packageId: second.packageId,
      historical: false,
    });
  } finally {
    service.close();
    await rm(root, { recursive: true, force: true });
  }
});

const regulatedService = async (root: string) => {
  const service = new PlatformControlService(join(root, 'control.sqlite'), new OutcomeExecutor({
    status: 'succeeded', exitProven: true, cleanedUp: true,
  }), undefined, {
    requireArtifacts: false,
    releaseTier: {
      environment: 'production',
      dataClass: 'real',
      regulated: true,
      tenantCap: 'A1',
      signingRulesKnown: true,
    },
  });
  service.registerApp(draft(), operator);
  const app = service.listApps('ACTIVE', operator).find((item) => item.appId === 'listing');
  assert.ok(app);
  return { service, digest: app.releaseDigest };
};

test('DLV-02: a regulated release needs the named signer program and persists an A1 receipt', async () => {
  const root = await mkdtemp(join(tmpdir(), 'b1b-dlv02-'));
  const { service, digest } = await regulatedService(root);
  try {
    assert.throws(
      () => service.approveRelease({ appId: 'listing', appVersion: '1.0.0', releaseDigest: digest }, approver),
      isPlatformError('APP_APPROVAL_SIGNOFF_REQUIRED'),
    );
    assert.throws(
      () => service.approveRelease({
        appId: 'listing',
        appVersion: '1.0.0',
        releaseDigest: digest,
        signoffTickets: [{
          ticketId: 'ticket-proxy',
          gateId: 'release',
          requiredLevel: 'QA',
          signoffClass: 'signer',
          namedSigner: 'session:someone-else',
        }],
      }, approver),
      isPlatformError('APP_APPROVAL_SIGNOFF_REQUIRED'),
      'the ticket must name the acting principal, never a proxy',
    );
    const testSetDigest = 'd'.repeat(64);
    const verification = {
      artifactRevision: 2,
      testSetDigest,
      expectedArtifactRevision: 2,
      expectedTestSetDigest: testSetDigest,
    };
    service.approveRelease({
      appId: 'listing',
      appVersion: '1.0.0',
      releaseDigest: digest,
      verification,
      signoffTickets: [{
        ticketId: 'ticket-qa',
        gateId: 'release',
        requiredLevel: 'QA',
        signoffClass: 'signer',
        namedSigner: approver.actorId,
      }],
    }, approver);
    const stored = new PlatformStore(join(root, 'control.sqlite'));
    try {
      const receipt = stored.releaseReceiptLatest('listing', '1.0.0', digest);
      assert.ok(receipt, 'tier receipt is persisted, not only computed in memory');
      assert.equal(receipt.tier, 'A1');
      assert.equal(receipt.autoReleasable, false);
      const document = JSON.parse(receipt.document) as { basis: string[] };
      assert.ok(document.basis.includes('REGULATED_ALWAYS_A1'));
    } finally {
      stored.close();
    }
    assert.ok(auditedActions(service).includes('APP_RELEASE_TIER_ADMITTED'));
  } finally {
    service.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('QCP-05: the deterministic receipt binds artifact revision and test set, and the intent binds the release', async () => {
  const root = await mkdtemp(join(tmpdir(), 'b1b-qcp05-'));
  const service = new PlatformControlService(join(root, 'control.sqlite'), new OutcomeExecutor({
    status: 'succeeded', exitProven: true, cleanedUp: true,
  }), undefined, {
    requireArtifacts: false,
    releaseTier: {
      environment: 'development',
      dataClass: 'synthetic',
      regulated: false,
      signingRulesKnown: true,
    },
  });
  const testSetDigest = 'e'.repeat(64);
  try {
    service.registerApp(draft(), operator);
    const app = service.listApps('ACTIVE', operator).find((item) => item.appId === 'listing');
    assert.ok(app);
    assert.throws(
      () => service.approveRelease({
        appId: 'listing',
        appVersion: '1.0.0',
        releaseDigest: app.releaseDigest,
        verification: {
          artifactRevision: 3,
          testSetDigest,
          expectedArtifactRevision: 4,
          expectedTestSetDigest: testSetDigest,
        },
      }, approver),
      isPlatformError('RELEASE_DETERMINISTIC_RECEIPT_MISMATCH'),
      'a receipt for another artifact revision is not a receipt for this one',
    );
    assert.throws(
      () => service.approveRelease({
        appId: 'listing',
        appVersion: '1.0.0',
        releaseDigest: app.releaseDigest,
        signedIntent: { action: 'release.approve', releaseDigest: 'f'.repeat(64) },
      }, approver),
      isPlatformError('APP_APPROVAL_SIGNATURE_INTENT_INVALID'),
      'signing a different release digest is refused',
    );
    service.approveRelease({
      appId: 'listing',
      appVersion: '1.0.0',
      releaseDigest: app.releaseDigest,
      signedIntent: { action: 'release.approve', releaseDigest: app.releaseDigest, artifactRevision: 3 },
      verification: {
        artifactRevision: 3,
        testSetDigest,
        expectedArtifactRevision: 3,
        expectedTestSetDigest: testSetDigest,
      },
    }, approver);
    const stored = new PlatformStore(join(root, 'control.sqlite'));
    try {
      const receipt = stored.releaseReceiptLatest('listing', '1.0.0', app.releaseDigest);
      assert.ok(receipt);
      assert.equal(receipt.independence, 'deterministic');
      assert.equal(receipt.tier, 'A2');
      const document = JSON.parse(receipt.document) as { artifactRevision?: number; testSetDigest?: string };
      assert.equal(document.artifactRevision, 3, 'the receipt carries the artifact revision it certified');
      assert.equal(document.testSetDigest, testSetDigest);
    } finally {
      stored.close();
    }
  } finally {
    service.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('DLV-02: a real project reaches A2 only with a met track record, the tenant cap and independent QC', async () => {
  const root = await mkdtemp(join(tmpdir(), 'b1b-dlv02-a2-'));
  const testSetDigest = 'c'.repeat(64);
  const verification = {
    artifactRevision: 5,
    testSetDigest,
    expectedArtifactRevision: 5,
    expectedTestSetDigest: testSetDigest,
  };
  const service = new PlatformControlService(join(root, 'control.sqlite'), new OutcomeExecutor({
    status: 'succeeded', exitProven: true, cleanedUp: true,
  }), undefined, {
    requireArtifacts: false,
    releaseTier: {
      environment: 'production',
      dataClass: 'real',
      regulated: false,
      tenantCap: 'A2',
      signingRulesKnown: true,
    },
    releaseTrackRecordMet: () => true,
  });
  try {
    service.registerApp(draft(), operator);
    const app = service.listApps('ACTIVE', operator).find((item) => item.appId === 'listing');
    assert.ok(app);
    service.approveRelease({
      appId: 'listing',
      appVersion: '1.0.0',
      releaseDigest: app.releaseDigest,
      verification,
    }, approver);
    const stored = new PlatformStore(join(root, 'control.sqlite'));
    try {
      const receipt = stored.releaseReceiptLatest('listing', '1.0.0', app.releaseDigest);
      assert.ok(receipt);
      assert.equal(receipt.tier, 'A2');
      assert.equal(receipt.autoReleasable, true);
      const document = JSON.parse(receipt.document) as { basis: string[] };
      assert.deepEqual(document.basis, ['TRACK_RECORD_MET_TENANT_CAP_ALLOWS']);
    } finally {
      stored.close();
    }
  } finally {
    service.close();
    await rm(root, { recursive: true, force: true });
  }
});

class UnprovenExitExecutor implements RunExecutor {
  readonly kind = 'b1b-unproven';
  async dispatch(input: { launchId?: string; fencingToken?: number }): Promise<RunLaunch> {
    return {
      launchId: input.launchId ?? 'launch-unproven',
      fencingToken: input.fencingToken ?? 1,
      outcome: Promise.resolve<RunOutcome>({
        status: 'failed',
        error: 'WORKER_EXIT_UNPROVEN',
        exitProven: false,
        cleanedUp: false,
      }),
    };
  }
  async cancel(): Promise<boolean> {
    return true;
  }
}

test('RUN-03: terminal closure drives the real reconcile ports; missing evidence is recorded as an A1 gap', async () => {
  const root = await mkdtemp(join(tmpdir(), 'b1b-run03-'));
  const service = new PlatformControlService(join(root, 'control.sqlite'), new UnprovenExitExecutor(), undefined, {
    requireArtifacts: false,
  });
  try {
    service.registerApp(draft(), operator);
    const run = service.createRun('listing', '1.0.0', { goal: 'unproven exit' }, operator);
    await service.dispatchRun(run.runId, run.snapshot.revision, supervisor);
    assert.equal(await waitForTerminal(service, run.runId), 'UNKNOWN');
    const actions = auditedActions(service);
    assert.ok(
      actions.includes('RUN_RECONCILE_AUTOMATIC'),
      'the terminal closure calls the reconcile kernel through production ports, not only the manual API',
    );
    assert.ok(
      actions.includes('RUN_RECONCILE_UNKNOWN'),
      'insufficient evidence is recorded as a gap (A1 hold), never silently settled',
    );
    assert.equal(service.getRun(run.runId, operator).snapshot.state, 'UNKNOWN');
  } finally {
    service.close();
    await rm(root, { recursive: true, force: true });
  }
});
