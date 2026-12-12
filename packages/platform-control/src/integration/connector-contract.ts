/** 企业集成连接器合同（ENT-05）：连接声明（方向、用途、数据边界、幂等键、外部确认、补偿）
 *  的封闭校验，以及按目标与操作的写边界。核心规则：到达消息队列不代表外部业务写入成功，
 *  出站/双向写入必须有幂等键与外部确认；业务连接未获准写真实临床系统时对写操作保持关闭。 */
import { PlatformError } from '../registry.js';

/** 连接器业务类别：身份/目录、受控文档、凭据、计量、SIEM、获准业务系统。 */
export type ConnectorKind = 'identity' | 'document' | 'credential' | 'metering' | 'siem' | 'business';

/** 连接方向：入站（只读拉取）、出站（向外写入）或双向。 */
export type ConnectorDirection = 'inbound' | 'outbound' | 'bidirectional';

/** 外部确认方式：none（无）、receipt（外部回执）、manual（人工对账）。 */
export type ConnectorConfirmation = 'none' | 'receipt' | 'manual';

/** 连接声明：一条有版本的集成适配器的全部合同事实；登记边界用 validateConnector 校验。 */
export interface ConnectorDescriptor {
  /** 连接器稳定标识。 */
  id: string;
  /** 业务类别。 */
  kind: ConnectorKind;
  /** 数据方向。 */
  direction: ConnectorDirection;
  /** 用途：这条连接为什么存在。 */
  purpose: string;
  /** 数据边界：允许跨边界的数据范围，越界即违约。 */
  dataBoundary: string;
  /** 幂等键说明：对端重复应答时以它去重；出站/双向必填。 */
  idempotencyKey: string;
  /** 声明合同版本，必须是正整数。 */
  schemaVersion: number;
  /** 外部确认方式；出站/双向不得为 'none'。 */
  externalConfirmation: ConnectorConfirmation;
  /** 补偿说明（可选）：写错之后如何回滚或对冲。 */
  compensation?: string;
  /** 获准目标清单；写操作只允许落到清单内的目标。 */
  readonly approvedTargets: readonly string[];
  /** 是否获准写入真实临床系统；false 时业务类连接对一切写操作保持关闭。 */
  clinicalWriteApproved: boolean;
}

/** 校验一条连接声明的封闭合同：必填字段、出站/双向的幂等键与外部确认、合同版本、
 *  临床写获准必须伴随获准目标。一次收集全部问题，错误码按首次出现顺序去重。
 *  输入：待校验描述符（运行时字段可能缺失）；返回 { ok: true } 或 { ok: false, codes }；
 *  失败不抛错；无副作用。 */
export function validateConnector(descriptor: ConnectorDescriptor): { ok: true } | { ok: false; codes: string[] } {
  const codes: string[] = [];
  const push = (code: string): void => {
    if (!codes.includes(code)) codes.push(code);
  };
  const record = descriptor as Partial<ConnectorDescriptor> | null | undefined;
  if (!record || typeof record !== 'object') return { ok: false, codes: ['INTEGRATION_FIELD_MISSING'] };
  const absent = (value: unknown): boolean => value === undefined || value === null;
  const blank = (value: unknown): boolean => typeof value !== 'string' || !value.trim();
  if (
    blank(record.id) || blank(record.kind) || blank(record.direction) || blank(record.purpose)
    || blank(record.dataBoundary) || blank(record.externalConfirmation)
    || !Array.isArray(record.approvedTargets) || absent(record.clinicalWriteApproved)
  ) {
    push('INTEGRATION_FIELD_MISSING');
  }
  // 方向是封闭枚举：拼错的方向不能当成只读入站混过登记。
  const directions: readonly ConnectorDirection[] = ['inbound', 'outbound', 'bidirectional'];
  if (!absent(record.direction) && !directions.includes(record.direction as ConnectorDirection)) {
    push('INTEGRATION_DIRECTION_INVALID');
  }
  const outbound = record.direction === 'outbound' || record.direction === 'bidirectional';
  const keyAbsent = absent(record.idempotencyKey) || blank(record.idempotencyKey);
  if (outbound && keyAbsent) push('INTEGRATION_IDEMPOTENCY_REQUIRED');
  if (!outbound && keyAbsent) push('INTEGRATION_FIELD_MISSING');
  // 外部确认方式是封闭枚举；出站/双向必须声明回执或人工对账，不能拿未知值绕过。
  const confirmations: readonly ConnectorConfirmation[] = ['none', 'receipt', 'manual'];
  if (!absent(record.externalConfirmation) && !confirmations.includes(record.externalConfirmation as ConnectorConfirmation)) {
    push('INTEGRATION_CONFIRMATION_INVALID');
  }
  if (outbound && record.externalConfirmation === 'none') push('INTEGRATION_CONFIRMATION_REQUIRED');
  if (typeof record.schemaVersion !== 'number' || !Number.isInteger(record.schemaVersion) || record.schemaVersion < 1) {
    push('INTEGRATION_SCHEMA_VERSION_INVALID');
  }
  if (record.clinicalWriteApproved === true && (!Array.isArray(record.approvedTargets) || record.approvedTargets.length === 0)) {
    push('INTEGRATION_TARGETS_REQUIRED');
  }
  return codes.length === 0 ? { ok: true } : { ok: false, codes };
}

/** 按目标与操作放行连接器访问：只读一律放行（可证明只读的连接不需要获准目标）；
 *  写操作先查临床写开关（业务连接未获准时保持关闭，先于目标检查抛出），
 *  再要求目标在获准清单内。输入：描述符、目标标识、操作；失败抛 PlatformError；无副作用。 */
export function assertOpenForTarget(descriptor: ConnectorDescriptor, target: string, operation: 'read' | 'write'): void {
  if (operation === 'read') return;
  if (descriptor.kind === 'business' && descriptor.clinicalWriteApproved !== true) {
    throw new PlatformError('INTEGRATION_CLINICAL_WRITE_CLOSED', `${descriptor.id} → ${target}: 临床写入未获准，连接保持关闭`);
  }
  if (!descriptor.approvedTargets.includes(target)) {
    throw new PlatformError('INTEGRATION_TARGET_NOT_APPROVED', `${descriptor.id} → ${target}: 目标不在获准清单内`);
  }
}
