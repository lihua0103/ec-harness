/** 基线类合同（PLT-01）：输入基线只追加；Work 建基线后切默认发布，后派 Run 不混入新默认。
 *
 *  CTL-BASE-02 走服务层（PlatformControlService）：基线的解析与「同一 Work 后派 Run」的绑定
 *  是服务行为，存储层单独复现不出来。场景步骤取自 tests/d26-freeze-outbox.test.ts（默认指针
 *  回滚只改新 Work 路由）与 tests/w6-extension-drill.test.ts（切默认后既有 Work 新 Run 按原
 *  绑定重验）。 */
import { PlatformControlService, type RunExecutor, type RunLaunch } from '../../../../packages/platform-control/src/service.ts';
import { InputBaselineRepository } from '../../../../packages/platform-control/src/input-baselines.ts';
import type { RunRecord } from '../../../../packages/platform-control/src/store.ts';
import {
  dbPathIn, openControlStore, rmSafe, runProbe, runProbeAsync, SHA, tempRoot, type ContractResult,
} from './support.ts';

const SYN_APP = 'syn-base02';
const operator = { actorId: 'session:base02', kind: 'operator' as const };
const supervisor = { actorId: 'service:base02', kind: 'service' as const };

/** CTL-BASE-01：追加两批产生修订 1、2，history 里旧修订 digest/sourceRef 保持原值。 */
const probeBaselineAppendOnly = (): ContractResult => {
  const root = tempRoot('base01');
  const store = openControlStore(root);
  try {
    const baselines = new InputBaselineRepository(store);
    const first = baselines.append({ workId: 'w-base01', sourceRef: 'dir:/syn/v1', digest: SHA('a') }, 'probe');
    const second = baselines.append({ workId: 'w-base01', sourceRef: 'dir:/syn/v2', digest: SHA('b') }, 'probe');
    const history = baselines.history('w-base01');
    const latest = baselines.latest('w-base01');
    const oldUnchanged = history.length === 2
      && history[0]?.digest === SHA('a')
      && history[0]?.sourceRef === 'dir:/syn/v1';
    const pass = first.revision === 1 && second.revision === 2 && oldUnchanged
      && latest?.revision === 2 && latest?.digest === SHA('b');
    return {
      id: 'CTL-BASE-01',
      status: pass ? 'PASS' : 'GAP',
      observed: pass
        ? `追加两批得到修订 1、2；history 共 ${history.length} 条，修订 1 的 digest/sourceRef 保持原值，latest 指向修订 2。`
        : `revision=${String(first.revision)}/${String(second.revision)}，history=${history.length} 条，旧修订 digest=${String(history[0]?.digest).slice(0, 8)}…，latest revision=${String(latest?.revision)}。`,
      evidence: 'InputBaselineRepository.append 两次；history/latest 读回核对修订号、digest 与 sourceRef。',
    };
  } finally {
    store.close();
    rmSafe(root);
  }
};

/** 记录派发载荷的最小执行器：只看 Run 绑定的版本与计划里的版本。 */
class RecordingExecutor implements RunExecutor {
  readonly kind = 'recording';
  readonly received: Array<{ runId: string; runAppVersion: string; planAppVersion: string }> = [];
  async dispatch(input: { run: RunRecord; plan: { appVersion: string } }): Promise<RunLaunch> {
    this.received.push({ runId: input.run.runId, runAppVersion: input.run.appVersion, planAppVersion: input.plan.appVersion });
    return { launchId: `launch-base02-${this.received.length}`, fencingToken: this.received.length };
  }
  async cancel(): Promise<boolean> {
    return true;
  }
}

/** CTL-BASE-02：建 Work 记下基线后把默认发布切到新版本，同一 Work 后派 Run 仍解析同一基线内容、
 *  绑定原版本。任何一步被服务层拒绝都按实测报 GAP。
 *
 *  判定口径：基线账本只追加（每次 createWorkRun 追加一个修订，见 service createWorkRun），所以
 *  「解析同一基线」实测为：后派 Run 冻结的 inputDigest/派发提交摘要与切换前完全一致（不得混入
 *  新默认产生的输入），且 Run/计划/派发绑定仍是原版本 1.0.0。 */
const probeBaselineStableAcrossDefaultSwitch = async (): Promise<ContractResult> => {
  const root = tempRoot('base02');
  const executor = new RecordingExecutor();
  const service = new PlatformControlService(dbPathIn(root), executor);
  try {
    const frozenGoal = '同一冻结目标';
    const v1 = service.registerApp(synthAppDraft('1.0.0'), operator);
    service.registerApp(synthAppDraft('1.1.0'), operator);
    const first = service.setDefaultRelease(SYN_APP, '1.0.0', { expectedRevision: null }, operator);
    const work = service.createWork({ projectId: 'SYN-P', appId: SYN_APP, appVersion: '1.0.0', title: '基线合同工作' }, operator);
    const run1 = service.createWorkRun(work.workId, { goal: frozenGoal }, operator);
    const frozenDigest = service.getRun(run1.runId, operator).inputDigest;
    const before = service.inputBaselinesForWork(work.workId, 0, 10, operator).items;
    service.cancelRun(run1.runId, run1.snapshot.revision, operator); // 释放 one-active-per-work，给后派 Run 让位
    service.setDefaultRelease(SYN_APP, '1.1.0', { expectedRevision: first.revision }, operator);
    const run2 = service.createWorkRun(work.workId, { goal: frozenGoal }, operator);
    await service.dispatchOutbox(supervisor, { limit: 5 });
    const after = service.inputBaselinesForWork(work.workId, 0, 10, operator).items;
    const run2View = service.getRun(run2.runId, operator);
    const run2Commits = service.inputs(run2.runId, 0, 10, operator);
    const lastDispatch = executor.received.at(-1);
    const ledgerAppendOnlySameContent = before.length >= 1
      && after.length >= before.length
      && after.every((entry) => entry.digest === frozenDigest);
    const sameFrozenInput = run2View.inputDigest === frozenDigest
      && run2Commits.total >= 1
      && run2Commits.items.every((commit) => commit.contentDigest === frozenDigest);
    const boundOriginal = run2View.appVersion === '1.0.0' && run2View.releaseDigest === v1.releaseDigest;
    const dispatchedOriginal = lastDispatch?.runId === run2.runId && lastDispatch?.planAppVersion === '1.0.0';
    const pass = ledgerAppendOnlySameContent && sameFrozenInput && boundOriginal && dispatchedOriginal;
    return {
      id: 'CTL-BASE-02',
      status: pass ? 'PASS' : 'GAP',
      observed: pass
        ? `切默认到 1.1.0 后，同 Work 后派 Run 冻结的 inputDigest 与切换前一致（${frozenDigest.slice(0, 12)}…，账本 ${before.length}→${after.length} 条全为同一内容，只追加），Run 绑定仍 1.0.0（releaseDigest=v1），派发计划 appVersion=1.0.0。`
        : `切默认后基线账本 ${before.length}→${after.length} 条（digest 是否混入新内容：${after.some((entry) => entry.digest !== frozenDigest) ? '是' : '否'}），后派 Run inputDigest${run2View.inputDigest === frozenDigest ? '一致' : '已变'}、appVersion=${run2View.appVersion}、releaseDigest${run2View.releaseDigest === v1.releaseDigest ? '未变' : '指向新版本'}，派发计划 appVersion=${String(lastDispatch?.planAppVersion)}。`,
      evidence: 'PlatformControlService：registerApp×2、setDefaultRelease(1.0.0)→createWork/createWorkRun 取 frozenDigest→cancelRun 释放→setDefaultRelease(1.1.0)→同 Work createWorkRun+dispatchOutbox；inputBaselinesForWork/getRun().inputDigest/inputs() 提交摘要与执行器收到的派发载荷核对。',
    };
  } catch (error) {
    // 场景任一步被服务层拒绝都是实测到的行为：按 GAP 如实报告，不吞掉、不放宽。
    return {
      id: 'CTL-BASE-02',
      status: 'GAP',
      observed: `探针中途被拒：${error instanceof Error ? error.message : String(error)}`,
      evidence: 'PlatformControlService 场景步骤见合同 check；该步异常导致后续断言不可达，按实测 GAP 报告。',
    };
  } finally {
    service.close();
    rmSafe(root);
  }
};

/** 合成应用发布草稿：与包内测试 helpers.draft 同形状，appId 固定为合同专用应用。 */
const synthAppDraft = (version: string) => ({
  descriptor: {
    appId: SYN_APP,
    version,
    displayName: '基线合同应用',
    description: 'Synthetic application for the baseline storage contract.',
    listingTypes: ['Manual'],
    accountability: {
      businessOwner: 'clinical.dm',
      capabilityLimits: ['存储合同合成应用：不访问真实项目数据'],
      acceptanceSamples: ['scripts/storage-contract/adapters/control/baseline.ts'],
    },
  },
  requiredCapabilities: [{ capabilityId: 'listing', version: '1.0.0' }],
  providers: [{
    capabilityId: 'listing',
    version: '1.0.0',
    pluginId: `plugin-${SYN_APP}`,
    pluginVersion: version,
    artifactDigest: 'a'.repeat(64),
    protocolVersion: '1',
    inputSchemaVersion: `in-${version}`,
    outputSchemaVersion: `out-${version}`,
    dependencies: [],
  }],
  runtimeBundleDigest: 'b'.repeat(64),
});

/** 跑本类别全部合同，结果顺序与合同清单一致。 */
export const runBaseline = async (): Promise<ContractResult[]> => [
  runProbe('CTL-BASE-01', probeBaselineAppendOnly),
  await runProbeAsync('CTL-BASE-02', probeBaselineStableAcrossDefaultSwitch),
];
