/** 运行命令的意图拆分（command-intent）：按租户把一条运行命令消息拆成 (intentKey, intentHash)
 *  两级。intentKey 覆盖租户、实体、动作、版本与期望修订五元组，是 W3 按租户 Run 串行与幂等
 *  判定的键；intentHash 在同一五元组上追加 payloadDigest，供同意图下正文体差异的核对。租户
 *  只来自入参，不从命令正文推断；纯函数：不读 payload、不碰存储、不读时钟。 */
import { createHash } from 'node:crypto';
import type { RunCommandMessage } from '../command-outbox-store.js';

/** 意图判定的消息切片：五个字段全部进键或摘要；payload 一律不参与，也不从中推租户。 */
export type RunCommandIntentMessage = Pick<
  RunCommandMessage,
  'runId' | 'kind' | 'expectedRevision' | 'payloadVersion' | 'payloadDigest'
>;

/** 拆分产物：entityType 固定 'run'，entityId/action/actionVersion 取消息对应字段；文本字段
 *  原样参与键与摘要（trim 会合并不同身份，前后带空白一律拒收）。 */
export interface RunCommandIntent {
  tenantId: string;
  entityType: 'run';
  entityId: string;
  action: string;
  actionVersion: number;
  /** 意图键：[tenantId, entityId, action, actionVersion, expectedRevision] 规范 JSON 的 sha256。 */
  intentKey: string;
  /** 意图摘要：键的五元组追加 payloadDigest 后的 sha256。 */
  intentHash: string;
}

/** 文本的 sha256 十六进制摘要。 */
const sha256Hex = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex');

/** 非空且无前后空白校验：trim 静默去空白会合并不同身份，前后带空白与非空一样拒收；不符
 *  抛 COMMAND_INTENT_INVALID，返回原值。 */
function requiredText(field: string, value: string): string {
  if (typeof value !== 'string' || value.length === 0 || value.trim() !== value) {
    throw new Error(`COMMAND_INTENT_INVALID field=${field} reason=${value.trim().length === 0 ? 'EMPTY' : 'WHITESPACE'}`);
  }
  return value;
}

/** 版本校验：必须是安全正整数（payloadVersion 从 1 起）。 */
function requiredVersion(field: string, value: number): number {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new Error(`COMMAND_INTENT_INVALID field=${field} reason=VERSION_INVALID`);
  }
  return value;
}

/** 期望修订校验：null 表示不约束；给出时必须是安全非负整数。 */
function requiredExpectedRevision(value: number | null): number | null {
  if (value === null) return null;
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new Error(`COMMAND_INTENT_INVALID field=expectedRevision reason=REVISION_INVALID`);
  }
  return value;
}

/** 把意图拆成键与摘要：五元组序列化为规范 JSON 数组（元素全为原始值，JSON.stringify 保序
 *  即规范化，字符串元素带引号编码，分隔符不产生歧义），分别取 sha256。 */
export function buildCommandIntent(tenantId: string, message: RunCommandIntentMessage): RunCommandIntent {
  const tenant = requiredText('tenantId', tenantId);
  const entityId = requiredText('runId', message.runId);
  const action = requiredText('kind', message.kind);
  const payloadDigest = requiredText('payloadDigest', message.payloadDigest);
  const actionVersion = requiredVersion('payloadVersion', message.payloadVersion);
  const expectedRevision = requiredExpectedRevision(message.expectedRevision);
  const elements: Array<string | number | null> = [tenant, entityId, action, actionVersion, expectedRevision];
  return {
    tenantId: tenant,
    entityType: 'run',
    entityId,
    action,
    actionVersion,
    intentKey: sha256Hex(JSON.stringify(elements)),
    intentHash: sha256Hex(JSON.stringify([...elements, payloadDigest])),
  };
}
