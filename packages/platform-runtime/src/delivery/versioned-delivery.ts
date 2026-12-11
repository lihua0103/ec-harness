/** 版本化交付包：封存/交付/接收/撤回/替代的状态机、同名新版本、修订冲突防护、
 *  清单校验与下载授权判定；全部纯函数，迁移返回新对象、不改入参。 */

/** 交付包状态：SEALED 封存、DELIVERED 已交付、RECEIVED 已接收（需接收方证据）、WITHDRAWN/SUPERSEDED 终态。 */
export type DeliveryState = 'SEALED' | 'DELIVERED' | 'RECEIVED' | 'WITHDRAWN' | 'SUPERSEDED';

/** 终态集合：WITHDRAWN 与 SUPERSEDED 之后保留审计，不再接受任何状态迁移。 */
export const DELIVERY_TERMINAL_STATES: readonly DeliveryState[] = ['WITHDRAWN', 'SUPERSEDED'];

/** 清单项：包内一个工件的相对路径、十六进制摘要与字节大小。 */
export interface ManifestEntry {
  path: string;
  digest: string;
  size: number;
}

/** 交付包历史条目：一次状态迁移的时间、操作者、动作与可选备注。 */
export interface DeliveryHistoryEntry {
  at: string;
  actor: string;
  action: 'seal' | 'deliver' | 'receive' | 'withdraw' | 'supersede';
  note?: string;
}

/** 交付包：版本化（同名新版本 version 递增）且带修订号（每次迁移 revision 递增）的封存包。 */
export interface DeliveryPackage {
  packageId: string;
  name: string;
  version: number;
  revision: number;
  state: DeliveryState;
  manifest: readonly ManifestEntry[];
  sealedAt: string;
  createdBy: string;
  history: readonly DeliveryHistoryEntry[];
  supersededBy?: string;
}

/** 交付域错误：携带稳定错误码，message 为人读补充。 */
export class DeliveryError extends Error {
  constructor(readonly code: string, message?: string) {
    super(message ?? code);
  }
}

/** 通用迁移入参：调用方声明的期望修订号与本次动作的时间、操作者。 */
export interface DeliveryTransitionInput {
  expectedRevision: number;
  at: string;
  actor: string;
}

const isAbsolutePath = (path: string): boolean =>
  path.startsWith('/') || path.startsWith('\\') || /^[A-Za-z]:/.test(path);

const hasParentSegment = (path: string): boolean =>
  path.split(/[\\/]/).some((segment) => segment === '..');

const isHex = (value: string): boolean => /^[0-9a-fA-F]+$/.test(value);

const fail = (code: string, detail: string): never => {
  throw new DeliveryError(code, detail);
};

/** 校验清单：非空；路径相对、不含 `..`、不重复；摘要为长度不小于 8 的十六进制；大小为非负整数。 */
const assertManifest = (manifest: readonly ManifestEntry[]): void => {
  if (!Array.isArray(manifest) || manifest.length === 0) {
    fail('DELIVERY_MANIFEST_EMPTY', '清单不能为空');
  }
  const seen = new Set<string>();
  for (let index = 0; index < manifest.length; index += 1) {
    const entry = manifest[index];
    const label = `manifest[${index}]`;
    const path = entry.path;
    if (typeof path !== 'string' || path === '' || isAbsolutePath(path) || hasParentSegment(path)) {
      fail('DELIVERY_MANIFEST_PATH_INVALID', `${label}.path 非法: ${String(path)}`);
    }
    if (seen.has(path)) fail('DELIVERY_MANIFEST_PATH_INVALID', `${label}.path 重复: ${path}`);
    seen.add(path);
    const digest = entry.digest;
    if (typeof digest !== 'string' || digest.length < 8 || !isHex(digest)) {
      fail('DELIVERY_MANIFEST_DIGEST_INVALID', `${label}.digest 非法: ${String(digest)}`);
    }
    const size = entry.size;
    if (typeof size !== 'number' || !Number.isSafeInteger(size) || size < 0) {
      fail('DELIVERY_MANIFEST_SIZE_INVALID', `${label}.size 非法: ${String(size)}`);
    }
  }
};

/** 内部共用迁移：终态检查（CLOSED）→ 修订比对（STALE）→ 状态合法性（STATE_INVALID）→ 生成新对象并追加历史。 */
const applyTransition = (
  pkg: DeliveryPackage,
  input: DeliveryTransitionInput,
  spec: { action: DeliveryHistoryEntry['action']; from: readonly DeliveryState[]; to: DeliveryState; note?: string; supersededBy?: string },
): DeliveryPackage => {
  if (DELIVERY_TERMINAL_STATES.includes(pkg.state)) {
    fail('DELIVERY_PACKAGE_CLOSED', `包 ${pkg.packageId} 已是终态 ${pkg.state}，不可再迁移`);
  }
  if (input.expectedRevision !== pkg.revision) {
    fail('DELIVERY_PACKAGE_REVISION_STALE', `期望修订 ${input.expectedRevision}，实际 ${pkg.revision}`);
  }
  if (!spec.from.includes(pkg.state)) {
    fail('DELIVERY_STATE_INVALID', `状态 ${pkg.state} 不可迁移到 ${spec.to}`);
  }
  const entry: DeliveryHistoryEntry = spec.note === undefined
    ? { at: input.at, actor: input.actor, action: spec.action }
    : { at: input.at, actor: input.actor, action: spec.action, note: spec.note };
  const next: DeliveryPackage = {
    packageId: pkg.packageId,
    name: pkg.name,
    version: pkg.version,
    revision: pkg.revision + 1,
    state: spec.to,
    manifest: pkg.manifest,
    sealedAt: pkg.sealedAt,
    createdBy: pkg.createdBy,
    history: [...pkg.history, entry],
  };
  if (spec.supersededBy !== undefined) next.supersededBy = spec.supersededBy;
  return next;
};

const ANY_OPEN_STATE: readonly DeliveryState[] = ['SEALED', 'DELIVERED', 'RECEIVED'];

/** 封存新交付包：校验清单后返回 version 1、revision 1、状态 SEALED 并留 seal 历史。 */
export function sealPackage(input: {
  packageId: string;
  name: string;
  manifest: readonly ManifestEntry[];
  now: string;
  actor: string;
}): DeliveryPackage {
  assertManifest(input.manifest);
  return {
    packageId: input.packageId,
    name: input.name,
    version: 1,
    revision: 1,
    state: 'SEALED',
    manifest: [...input.manifest],
    sealedAt: input.now,
    createdBy: input.actor,
    history: [{ at: input.now, actor: input.actor, action: 'seal' }],
  };
}

/** 同名交付的下一个版本：校验新清单，旧包替代为 SUPERSEDED（revision+1 并留痕），返回新封存包与被替代包。 */
export function sealNextVersion(previous: DeliveryPackage, input: {
  packageId: string;
  manifest: readonly ManifestEntry[];
  now: string;
  actor: string;
}): { next: DeliveryPackage; superseded: DeliveryPackage } {
  if (DELIVERY_TERMINAL_STATES.includes(previous.state)) {
    fail('DELIVERY_PACKAGE_CLOSED', `包 ${previous.packageId} 已是终态 ${previous.state}，不可替代`);
  }
  assertManifest(input.manifest);
  const superseded = applyTransition(
    previous,
    { expectedRevision: previous.revision, at: input.now, actor: input.actor },
    { action: 'supersede', from: ANY_OPEN_STATE, to: 'SUPERSEDED', supersededBy: input.packageId, note: `被 ${input.packageId} 替代` },
  );
  const next: DeliveryPackage = {
    packageId: input.packageId,
    name: previous.name,
    version: previous.version + 1,
    revision: 1,
    state: 'SEALED',
    manifest: [...input.manifest],
    sealedAt: input.now,
    createdBy: input.actor,
    history: [{ at: input.now, actor: input.actor, action: 'seal', note: `替代 ${previous.packageId}` }],
  };
  return { next, superseded };
}

/** 交付动作：SEALED → DELIVERED；终态抛 CLOSED，修订不等抛 REVISION_STALE。 */
export function markDelivered(pkg: DeliveryPackage, input: DeliveryTransitionInput): DeliveryPackage {
  return applyTransition(pkg, input, { action: 'deliver', from: ['SEALED'], to: 'DELIVERED' });
}

/** 接收动作：DELIVERED → RECEIVED；接收方证据为空抛 RECEIVER_EVIDENCE_REQUIRED（技术回执不替代业务裁定）。 */
export function markReceived(pkg: DeliveryPackage, input: DeliveryTransitionInput & { receiverEvidence: string }): DeliveryPackage {
  if (typeof input.receiverEvidence !== 'string' || input.receiverEvidence.trim() === '') {
    fail('RECEIVER_EVIDENCE_REQUIRED', `包 ${pkg.packageId} 接收需要接收方证据`);
  }
  return applyTransition(pkg, input, { action: 'receive', from: ['DELIVERED'], to: 'RECEIVED', note: `证据 ${input.receiverEvidence}` });
}

/** 撤回交付包：任意非终态 → WITHDRAWN；终态抛 CLOSED，修订不等抛 REVISION_STALE。 */
export function withdrawDeliveryPackage(pkg: DeliveryPackage, input: DeliveryTransitionInput & { reason: string }): DeliveryPackage {
  return applyTransition(pkg, input, { action: 'withdraw', from: ANY_OPEN_STATE, to: 'WITHDRAWN', note: input.reason });
}

/** 替代：任意非终态 → SUPERSEDED 并写 supersededBy；终态抛 CLOSED，修订不等抛 REVISION_STALE。 */
export function supersedePackage(pkg: DeliveryPackage, input: DeliveryTransitionInput & { supersededBy: string }): DeliveryPackage {
  return applyTransition(pkg, input, { action: 'supersede', from: ANY_OPEN_STATE, to: 'SUPERSEDED', supersededBy: input.supersededBy, note: `被 ${input.supersededBy} 替代` });
}

/** 下载判定结论：拒绝时带原因码；放行时标注是否为被替代的历史版本。 */
export type DownloadVerdict = { ok: false; code: string } | { ok: true; historical: boolean };

/** 下载判定：下载单独授权（未授权拒 DOWNLOAD_NOT_AUTHORIZED）；已撤回拒 DELIVERY_WITHDRAWN；被替代历史版本放行且 historical。 */
export function canDownload(pkg: DeliveryPackage, input: { authorized: boolean }): DownloadVerdict {
  if (!input.authorized) return { ok: false, code: 'DOWNLOAD_NOT_AUTHORIZED' };
  if (pkg.state === 'WITHDRAWN') return { ok: false, code: 'DELIVERY_WITHDRAWN' };
  return { ok: true, historical: pkg.state === 'SUPERSEDED' };
}
