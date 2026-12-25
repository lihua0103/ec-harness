/** 版本化交付适配（DLV-01）：把控制面的交付包记录映射成内核版本化交付包，为「同一工作再次封存同名交付」
 *  给出新版本号与被替代的旧包，为单个交付包的下载给出放行/拒绝判定与历史版本标记。
 *
 *  内核的 DeliveryError 与控制面的 PlatformError 同名不同类，这里只按稳定错误码映射，不做 instanceof 判断。
 *  全部纯函数：不持库、不鉴权、不落盘，不改入参。封存流程与下载路由的挂接由后续任务完成，
 *  本文件不接 service.ts / http.ts / store.ts。 */
import {
  canDownload,
  DELIVERY_TERMINAL_STATES,
  sealNextVersion,
  sealPackage,
  type DeliveryPackage,
  type DeliveryState,
  type ManifestEntry,
} from '@ec-clinical/platform-runtime';
import { PlatformError } from '../registry.js';
import type { DeliveryManifest, DeliveryPackageRecord } from '../store.js';

/** 清单条目映射：工件名即包内路径，摘要与字节数原样搬运，不改写、不补默认值。 */
const toManifestEntries = (manifest: DeliveryManifest): ManifestEntry[] =>
  manifest.artifacts.map((artifact) => ({ path: artifact.name, digest: artifact.digest, size: artifact.bytes }));

/** 交付名：工件名排序后的规范串。同一工作里工件名集合相同即视为同名交付；
 *  用 JSON 串而非分隔符拼接，避免工件名里含分隔符时把两份不同清单认成同名。
 *  @param manifest 交付清单
 *  @returns 排序后的 JSON 规范串（含重复名，顺序无关）
 *  @throws 不抛错；artifacts 缺失时由调用方先行校验
 *  @sideEffect 无 */
export function deliveryNameOf(manifest: DeliveryManifest): string {
  return JSON.stringify(manifest.artifacts.map((artifact) => artifact.name).sort());
}

/** 记录映射：控制面交付包记录 → 内核版本化交付包。
 *  @param record 控制面交付包记录（store.DeliveryPackageRecord）
 *  @returns 内核 DeliveryPackage：清单条目 path=工件名、digest、size=bytes；version 缺省按 1；
 *           sealedAt/createdBy 取 createdAt/sealedBy；历史只放一条 seal，其余迁移历史由内核动作补齐
 *  @throws 不抛错（清单不合法时映射结果交给内核校验）
 *  @sideEffect 无，返回新对象 */
export function toKernelPackage(record: DeliveryPackageRecord): DeliveryPackage {
  const kernel: DeliveryPackage = {
    packageId: record.packageId,
    name: deliveryNameOf(record.manifest),
    version: record.version ?? 1,
    revision: record.revision,
    state: record.state,
    manifest: toManifestEntries(record.manifest),
    sealedAt: record.createdAt,
    createdBy: record.sealedBy,
    history: [{ at: record.createdAt, actor: record.sealedBy, action: 'seal' }],
  };
  if (record.supersededBy !== undefined) kernel.supersededBy = record.supersededBy;
  return kernel;
}

/** 清单依据引用的已知键：程序依据、规则集合与环境版本。 */
const REFERENCE_KEYS = ['programRef', 'ruleRefs', 'environmentVersion'] as const;

/** 校验清单的依据引用：可以不给；给了就必须是对象，键只能是已知的三种，
 *  programRef / environmentVersion 给就必须是非空字符串，ruleRefs 给就必须是非空字符串数组。
 *  不合法抛 DELIVERY_MANIFEST_INVALID；不改入参、无副作用。 */
function assertManifestReferences(references: unknown): void {
  if (references === undefined) return;
  if (typeof references !== 'object' || references === null || Array.isArray(references)) {
    throw new PlatformError('DELIVERY_MANIFEST_INVALID', 'references 必须是对象');
  }
  const given = references as Record<string, unknown>;
  for (const key of Object.keys(given)) {
    if (!(REFERENCE_KEYS as readonly string[]).includes(key)) {
      throw new PlatformError('DELIVERY_MANIFEST_INVALID', `references.unknownKey:${key}`);
    }
  }
  for (const key of ['programRef', 'environmentVersion'] as const) {
    const value = given[key];
    if (value !== undefined && (typeof value !== 'string' || value === '')) {
      throw new PlatformError('DELIVERY_MANIFEST_INVALID', `references.${key}`);
    }
  }
  const ruleRefs = given.ruleRefs;
  if (ruleRefs === undefined) return;
  const valid =
    Array.isArray(ruleRefs) &&
    ruleRefs.length > 0 &&
    ruleRefs.every((item) => typeof item === 'string' && item !== '');
  if (!valid) throw new PlatformError('DELIVERY_MANIFEST_INVALID', 'references.ruleRefs');
}

/** 校验交付清单：走内核同一条清单校验路径，失败统一映射成控制面的 DELIVERY_MANIFEST_INVALID。
 *  内核把校验函数收在模块内部（未导出），带校验的封存入口在构造包之前先校验清单，
 *  因此用一次丢弃结果的封存调用来触发同一条校验；probe 的 id/时间/操作者不参与校验。
 *  内核不校验 references，这一段在本函数补齐。
 *  @param manifest 交付清单
 *  @returns 无（合法时静默返回）
 *  @throws PlatformError('DELIVERY_MANIFEST_INVALID')：清单为空、路径非法或重复、摘要非法、大小非法、
 *          references 含未知键或类型不对
 *  @sideEffect 无，不写库、不产生包 */
export function assertDeliveryManifest(manifest: DeliveryManifest): void {
  assertManifestReferences(manifest.references);
  try {
    sealPackage({
      packageId: 'manifest-probe',
      name: 'manifest-probe',
      manifest: toManifestEntries(manifest),
      now: '',
      actor: '',
    });
  } catch (error) {
    const code = (error as { code?: unknown }).code;
    const detail = error instanceof Error ? error.message : String(error);
    throw new PlatformError('DELIVERY_MANIFEST_INVALID', `${typeof code === 'string' ? code : 'MANIFEST_INVALID'}: ${detail}`);
  }
}

/** 封存计划：本次封存应落的版本号、被替代的旧包 id 与旧包被替代后的迁移结果（没有旧包时都为 null/version 1）。 */
export interface SealPlan {
  version: number;
  supersedes: string | null;
  /** 旧包被替代后的样子（revision +1、state 与 supersededBy 已变），可直接落库；无旧包为 null。 */
  superseded: { packageId: string; revision: number; state: DeliveryState; supersededBy: string } | null;
  /** 传入历史包时同名历史（含撤回/替代/终态）的最大版本号；未传历史时缺省不出现。 */
  historyMaxVersion?: number;
}

/** 封存计划的可选历史输入：传入同一工作的全部历史包（含已被撤回/替代/终态包）后，
 *  版本号按历史最大版本 +1 推导且绝不回退到 1；不传时保持原有按存活前驱推导的行为。 */
export interface SealPlanOptions {
  history?: readonly DeliveryPackageRecord[];
}

/** 存活包：未被替代（supersededBy 为空）且状态不在交付包终态集合里。
 *  已撤回 / 已替代的包不得当前驱，否则内核会以 DELIVERY_PACKAGE_CLOSED 拒绝，该交付名此后无法再封存。 */
const isLivePackage = (record: DeliveryPackageRecord): boolean =>
  (record.supersededBy ?? '') === '' && !DELIVERY_TERMINAL_STATES.includes(record.state);

/** 前驱排序：版本号大的在前，版本号相同再按 packageId 升序，保证多个命中时结果确定。 */
const byPredecessorOrder = (left: DeliveryPackageRecord, right: DeliveryPackageRecord): number =>
  (right.version ?? 1) - (left.version ?? 1) || left.packageId.localeCompare(right.packageId);

/** 在存活包里找可被替代的旧包：同名且仍是存活状态；多个命中时取版本号最大的，版本号相同再按 packageId 排序。 */
const findPredecessor = (
  livePackages: readonly DeliveryPackageRecord[],
  name: string,
): DeliveryPackageRecord | undefined => {
  const candidates = livePackages.filter(
    (record) => isLivePackage(record) && deliveryNameOf(record.manifest) === name,
  );
  const ordered = [...candidates].sort(byPredecessorOrder);
  return ordered[0];
};

/** 同名历史（含已被撤回/替代/终态的历史包与传入的存活包）里的最大版本号；无同名历史为 0。 */
const historyMaxVersionOf = (
  livePackages: readonly DeliveryPackageRecord[],
  history: readonly DeliveryPackageRecord[],
  name: string,
): number => {
  let max = 0;
  for (const record of [...livePackages, ...history]) {
    if (deliveryNameOf(record.manifest) !== name) continue;
    const version = record.version ?? 1;
    if (version > max) max = version;
  }
  return max;
};

/** 封存计划：入参 livePackages 已经是同一工作的存活包；找同名且仍存活的那一个，
 *  有就按内核规则得到版本号 +1、被替代包 id 与旧包迁移结果，没有就落版本 1。
 *  EL-03 修正：传入 options.history（同一工作全部历史包，含已被撤回/替代/终态包）时，
 *  版本号取同名历史最大版本 +1，绝不因撤回/替代/终态而回退到 1；不传 history 时保持原有行为。
 *  @param livePackages 同一工作的交付包记录（终态包会被本函数排除）
 *  @param incomingManifest 本次要封存的交付清单
 *  @param input packageId 本次新包 id、now 封存时刻、actor 操作者
 *  @param options 可选历史输入 { history }：传入后版本按历史最大版本 +1 且不回退
 *  @returns { version, supersedes, superseded }：version 为新包版本号；supersedes 为被替代旧包 id，无旧包为 null；
 *           superseded 为旧包迁移后的 revision/state/supersededBy，无旧包为 null
 *  @throws PlatformError('DELIVERY_MANIFEST_INVALID') 清单不合法；
 *          PlatformError('DELIVERY_PACKAGE_CLOSED' / 'DELIVERY_PACKAGE_REVISION_STALE') 旧包已是终态或修订漂移
 *  @sideEffect 无；被替代包的迁移结果由调用方落库，本函数只算计划 */
export function planSeal(
  livePackages: readonly DeliveryPackageRecord[],
  incomingManifest: DeliveryManifest,
  input: { packageId: string; now: string; actor: string },
  options?: SealPlanOptions,
): SealPlan {
  assertDeliveryManifest(incomingManifest);
  const name = deliveryNameOf(incomingManifest);
  const previous = findPredecessor(livePackages, name);
  const history = options?.history;
  const historyMax = history === undefined ? 0 : historyMaxVersionOf(livePackages, history, name);
  const floor = history === undefined ? 1 : Math.max(historyMax + 1, 1);
  if (previous === undefined) {
    const plan: SealPlan = { version: floor, supersedes: null, superseded: null };
    if (history !== undefined) plan.historyMaxVersion = historyMax;
    return plan;
  }
  let sealed: ReturnType<typeof sealNextVersion>;
  try {
    sealed = sealNextVersion(toKernelPackage(previous), {
      packageId: input.packageId,
      manifest: toManifestEntries(incomingManifest),
      now: input.now,
      actor: input.actor,
    });
  } catch (error) {
    const code = (error as { code?: unknown }).code;
    throw new PlatformError(typeof code === 'string' ? code : 'DELIVERY_SEAL_FAILED', error instanceof Error ? error.message : String(error));
  }
  const plan: SealPlan = {
    version: Math.max(sealed.next.version, floor),
    supersedes: sealed.superseded.packageId,
    superseded: {
      packageId: sealed.superseded.packageId,
      revision: sealed.superseded.revision,
      state: sealed.superseded.state,
      supersededBy: sealed.superseded.supersededBy ?? input.packageId,
    },
  };
  if (history !== undefined) plan.historyMaxVersion = historyMax;
  return plan;
}

/** 单个交付包的下载判定：拒绝码原样以控制面 PlatformError 抛出，放行时标注是否为被替代的历史版本。
 *  @param record 交付包记录
 *  @param authorized 下载单独授权结果（与 run.read 等读取权限分开）
 *  @returns { historical }：true 表示该包已被替代、属历史版本，仍允许下载
 *  @throws PlatformError('DOWNLOAD_NOT_AUTHORIZED') 未授权；PlatformError('DELIVERY_WITHDRAWN') 已撤回
 *  @sideEffect 无，不记审计、不改状态 */
export function downloadVerdict(record: DeliveryPackageRecord, authorized: boolean): { historical: boolean } {
  const verdict = canDownload(toKernelPackage(record), { authorized });
  if (!verdict.ok) {
    throw new PlatformError(verdict.code, `交付包 ${record.packageId} 不可下载: ${verdict.code}`);
  }
  return { historical: verdict.historical };
}
