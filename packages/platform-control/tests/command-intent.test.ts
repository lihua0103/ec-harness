/** command-intent 的纯测：不碰存储、不起 PG。覆盖同键异摘要、跨租户/版本/修订、分隔符
 *  歧义、规范固定向量与空值/非法版本拒收。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { buildCommandIntent } from '../src/run-command/command-intent.js';

/** 固定向量：五元组与摘要都取简单值，键与摘要的十六进制结果在此钉死，改拼法即破。 */
const VECTOR = {
  tenantId: 'tenant-a',
  runId: 'run-1',
  kind: 'run.bind-knowledge',
  payloadVersion: 1,
  expectedRevision: 7 as number | null,
  payloadDigest: 'aa',
};

const intentOf = (overrides: Partial<typeof VECTOR> = {}, tenantId = VECTOR.tenantId) =>
  buildCommandIntent(tenantId, { ...VECTOR, ...overrides });

test('拆分产物按消息字段逐项落位，entityType 固定 run', () => {
  const intent = intentOf();
  assert.deepEqual(
    {
      tenantId: intent.tenantId,
      entityType: intent.entityType,
      entityId: intent.entityId,
      action: intent.action,
      actionVersion: intent.actionVersion,
    },
    { tenantId: 'tenant-a', entityType: 'run', entityId: 'run-1', action: 'run.bind-knowledge', actionVersion: 1 },
  );
});

test('同键异摘要：只改 payloadDigest 时 intentKey 不变、intentHash 必变', () => {
  const base = intentOf();
  const other = intentOf({ payloadDigest: 'bb' });
  assert.equal(other.intentKey, base.intentKey);
  assert.notEqual(other.intentHash, base.intentHash);
  assert.match(base.intentKey, /^[0-9a-f]{64}$/);
  assert.match(base.intentHash, /^[0-9a-f]{64}$/);
});

test('规范固定向量：键与摘要等于约定五元组/六元组规范 JSON 的 sha256', () => {
  const intent = intentOf();
  assert.equal(intent.intentKey, '0b15e177296cab0d0eb7f69ecb09b1c3e1445187f7eeca3a3d70753597c0fccb');
  assert.equal(intent.intentHash, '9950919a40855f10a66c85820323807262fdb60861002daba4de41975e9dc1cf');
});

test('跨租户：租户不同则键与摘要都不同', () => {
  const base = intentOf();
  const other = intentOf({}, 'tenant-b');
  assert.notEqual(other.intentKey, base.intentKey);
  assert.notEqual(other.intentHash, base.intentHash);
});

test('跨版本：payloadVersion 不同则键不同', () => {
  assert.notEqual(intentOf({ payloadVersion: 2 }).intentKey, intentOf().intentKey);
});

test('跨修订：expectedRevision 不同则键不同，null 与 0 也区分', () => {
  const base = intentOf().intentKey;
  assert.notEqual(intentOf({ expectedRevision: 8 }).intentKey, base);
  assert.notEqual(intentOf({ expectedRevision: null }).intentKey, intentOf({ expectedRevision: 0 }).intentKey);
});

test('分隔符歧义：字段值含分隔符时按元素编码，换位重排不撞键', () => {
  // 'a:b'+'c' 与 'a'+'b:c' 若用裸分隔符拼接会同串，JSON 数组编码后必须不同键。
  const left = buildCommandIntent('a:b', { ...VECTOR, runId: 'c' });
  const right = buildCommandIntent('a', { ...VECTOR, runId: 'b:c' });
  assert.notEqual(left.intentKey, right.intentKey);
  assert.notEqual(left.intentHash, right.intentHash);
  // 值带引号、反斜杠与 JSON 语法字符也必须确定：同输入两次同键，换值不同键。
  const quoted = { runId: 'r"1\\:2,3]', digest: 'd"\\[1]' };
  assert.equal(intentOf(quoted).intentKey, intentOf(quoted).intentKey);
  assert.notEqual(intentOf(quoted).intentKey, intentOf({ runId: 'r' }).intentKey);
});

test('拒前后空白：文本字段带首尾空白视为不同身份，直接拒收不静默 trim', () => {
  for (const field of ['tenantId', 'runId', 'kind', 'payloadDigest'] as const) {
    const overrides = field === 'tenantId' ? {} : { [field]: '  x  ' };
    assert.throws(
      () => (field === 'tenantId' ? intentOf({}, ' tenant-a ') : intentOf(overrides)),
      /COMMAND_INTENT_INVALID/,
      `${field} 带前后空白`,
    );
  }
});

test('拒空：租户与四个文本字段空串或纯空白都抛 COMMAND_INTENT_INVALID', () => {
  for (const field of ['tenantId', 'runId', 'kind', 'payloadDigest'] as const) {
    for (const value of ['', '   ']) {
      const overrides = field === 'tenantId' ? {} : { [field]: value };
      assert.throws(
        () => (field === 'tenantId' ? intentOf({}, value) : intentOf(overrides)),
        /COMMAND_INTENT_INVALID/,
        `${field}=${JSON.stringify(value)}`,
      );
    }
  }
});

test('拒非法版本：payloadVersion 必须安全正整数，expectedRevision 必须安全非负整数', () => {
  for (const payloadVersion of [0, -1, 1.5, Number.NaN, Number.MAX_SAFE_INTEGER + 1]) {
    assert.throws(() => intentOf({ payloadVersion }), /COMMAND_INTENT_INVALID field=payloadVersion/);
  }
  for (const expectedRevision of [-1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
    assert.throws(() => intentOf({ expectedRevision }), /COMMAND_INTENT_INVALID field=expectedRevision/);
  }
  // 安全整数边界内取值可用：0 修订与 MAX_SAFE_INTEGER 修订都合法且键确定。
  assert.match(intentOf({ expectedRevision: 0 }).intentKey, /^[0-9a-f]{64}$/);
  assert.match(intentOf({ payloadVersion: Number.MAX_SAFE_INTEGER }).intentKey, /^[0-9a-f]{64}$/);
});

test('禁止从 payload 推租户：消息附带指向他租户的 payload 不影响拆分', () => {
  const base = intentOf();
  const withPayload = buildCommandIntent(VECTOR.tenantId, {
    ...VECTOR,
    payload: JSON.stringify({ tenantId: 'tenant-evil', runId: 'run-evil' }),
  } as typeof VECTOR & { payload: string });
  assert.deepEqual(withPayload, base);
});
