/** 角色卡受信权威（架构 §9 / CR01-05 r2）：Run 授权 roleVersionOf 与派步核卡 roleCardVerified
 *  共用同一无状态默认 loader（既有部署包真源 ROLE_CARDS_V2）与同一解析器；内部依赖注入仅实例闭包，
 *  无进程级可变状态、无全局 setter、不开放新外部源。默认包全 pending：无回执恒拒，仅内容摘要
 *  绑定的确定性验证回执可放行（2026-12-26）；不冒称 DB 实时更新、不代签业务/QA。
 *  - 先查唯一性后核验：同 id 出现多个（不论核签状态与顺序）一律 ROLE_CARD_DUPLICATE 拒绝。
 *  - 未签、缺失、空版本一律拒（undefined/false）；提供方故障抛固定安全码 ROLE_CARD_SOURCE_UNAVAILABLE，
 *    不静默、不泄原异常；其余真实异常原样上抛不吞。
 *  - 实例间互不影响；同一实例撤回在下一次解析即生效（每次取卡，不缓存）。
 *  - 演练（evaluation）不伪装生产：本权威只提供 production 语义解析，无 evaluation 旁路。 */
import {
  ROLE_CARDS_V2,
  ROLE_CARD_VALIDATION_RECEIPTS,
  assertRoleCardsUsable,
  type ClinicalRoleCardV2,
} from '@ec-clinical/platform-knowledge/role-cards';

/** 卡源：每次调用返回当前卡集（不缓存快照）；默认只认既有部署包真源。 */
export type RoleCardSource = () => readonly ClinicalRoleCardV2[];

/** 验证回执源：默认取平台包随版发布的确定性验证回执（摘要与卡内容绑定）。 */
export type RoleCardReceiptSource = () => readonly unknown[];

/** 无状态默认 loader：既有部署包角色卡（全 pending；仅内容摘要绑定回执可放行，不代签、不冒称热更新）。 */
export const defaultRoleCardSource: RoleCardSource = () => ROLE_CARDS_V2;

export const defaultRoleCardReceiptSource: RoleCardReceiptSource = () => ROLE_CARD_VALIDATION_RECEIPTS;

const nonBlank = (value: unknown): string | undefined =>
  typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined;

/** production 语义逐次解析：先查唯一性（多个同 id 全拒）后核验；
 *  未签/缺失/空版本 → undefined（只拒）；提供方故障抛 ROLE_CARD_SOURCE_UNAVAILABLE（固定码、不泄原异常）；
 *  仅 ROLE_CARD_UNVERIFIED 按拒处理，其余真实异常原样上抛（同 run-authorization-wiring 先例）。 */
export function resolveRoleCardVersion(
  source: RoleCardSource,
  roleId: string,
  receiptSource: RoleCardReceiptSource = defaultRoleCardReceiptSource,
): string | undefined {
  let cards: readonly ClinicalRoleCardV2[];
  try {
    cards = source();
  } catch {
    throw new Error('ROLE_CARD_SOURCE_UNAVAILABLE');
  }
  let receipts: readonly unknown[] = [];
  try {
    receipts = receiptSource();
  } catch {
    receipts = [];
  }
  let match: ClinicalRoleCardV2 | undefined;
  for (const card of cards) {
    if (card.id !== roleId) continue;
    if (match !== undefined) throw new Error('ROLE_CARD_DUPLICATE');
    match = card;
  }
  if (match === undefined) return undefined;
  try {
    assertRoleCardsUsable([match], 'production', receipts);
  } catch (error) {
    if (error instanceof Error && error.message.startsWith('ROLE_CARD_UNVERIFIED')) return undefined;
    throw error;
  }
  const raw: unknown = match.version;
  return typeof raw === 'string' ? nonBlank(raw)
    : typeof raw === 'number' && Number.isFinite(raw) ? String(raw)
      : undefined;
}

/** production 语义逐次核卡：与版本解析同一代码路径（同源同语义），任一拒因 → false。 */
export function resolveRoleCardVerified(
  source: RoleCardSource,
  roleId: string,
  receiptSource: RoleCardReceiptSource = defaultRoleCardReceiptSource,
): boolean {
  return resolveRoleCardVersion(source, roleId, receiptSource) !== undefined;
}

/** 受信权威实例闭包：授权 versionOf 与派步 verified 绑定同一 source；实例间互不影响。 */
export interface RoleCardAuthority {
  readonly versionOf: (role: string) => string | undefined;
  readonly verified: (roleId: string) => boolean;
}

/** 显式装配受信权威；缺省为部署包默认 loader。组合根按入口各建实例，不设进程级共享。 */
export function createRoleCardAuthority(
  source: RoleCardSource = defaultRoleCardSource,
  receiptSource: RoleCardReceiptSource = defaultRoleCardReceiptSource,
): RoleCardAuthority {
  return {
    versionOf: (role: string): string | undefined => resolveRoleCardVersion(source, role, receiptSource),
    verified: (roleId: string): boolean => resolveRoleCardVerified(source, roleId, receiptSource),
  };
}
