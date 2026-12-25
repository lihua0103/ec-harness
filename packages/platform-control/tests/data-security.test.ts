/** ENG-04 / REG-15：出口侧脱敏开关（日志、审计、导出）。
 *  断言重点：开关关/开两态、等长原位替换（长度与分隔符不变、不引入标记）、受保护字段清单
 *  精确匹配、三类出口各自生效、业务数据不经过这里。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DATA_SECURITY_ENV,
  PROTECTED_FIELDS,
  desensitizeNumber,
  desensitizeText,
  isDesensitizationEnabled,
  isProtectedField,
  redactForAudit,
  redactForExport,
  redactForLog,
  resolveDataSecurityConfig,
  validateDataSecurityConfig,
} from '../src/security/data-security.js';
import { validateConfig } from '../src/config.js';
import { PlatformError } from '../src/registry.js';

const on = { desensitize: true } as const;
const off = { desensitize: false } as const;
const KEY = 'synthetic-test-key';

const sample = {
  patientId: 'S-0001-2345',
  subjectName: '张三',
  phone: '13800001111',
  visitCount: 3,
  note: 'blood pressure stable',
};

test('switch: explicit config wins, env var is the fallback, invalid env fails closed', () => {
  assert.equal(isDesensitizationEnabled(off), false);
  assert.equal(isDesensitizationEnabled(on), true);
  assert.equal(isDesensitizationEnabled(), false);
  process.env[DATA_SECURITY_ENV] = 'true';
  try {
    assert.equal(isDesensitizationEnabled(), true);
    assert.equal(isDesensitizationEnabled(off), false);
    process.env[DATA_SECURITY_ENV] = 'off';
    assert.equal(isDesensitizationEnabled(), false);
    // C-22：无法识别的环境值显式抛 PLATFORM_CONFIG_INVALID，不再静默回落关闭（fail-open）。
    process.env[DATA_SECURITY_ENV] = 'not-a-flag';
    assert.throws(() => isDesensitizationEnabled(), (error: unknown) => {
      assert.ok(error instanceof PlatformError);
      assert.equal((error as PlatformError).code, 'PLATFORM_CONFIG_INVALID');
      return true;
    });
  } finally {
    delete process.env[DATA_SECURITY_ENV];
  }
  assert.deepEqual(resolveDataSecurityConfig(on), { desensitize: true });
  assert.deepEqual(resolveDataSecurityConfig(), { desensitize: false });
});

test('equal length in place: same length, separators kept, no marker characters added', () => {
  const value = 'S-0001-2345';
  const out = desensitizeText(value, { key: KEY });
  assert.equal(out.length, value.length);
  for (const index of [1, 6]) assert.equal(out[index], value[index]);
  assert.doesNotMatch(out, /[[\](){}*#]/, 'no brackets, stars or hash ids');
  // 同类字符：字母位仍是字母，数字位仍是数字。
  for (let index = 0; index < value.length; index += 1) {
    const original = value[index] as string;
    const replaced = out[index] as string;
    if (/\d/.test(original)) assert.match(replaced, /\d/);
    if (/[A-Za-z]/.test(original)) assert.match(replaced, /[A-Za-z]/);
  }
  // 同一密钥与输入稳定；不同输入不共用同一映射。
  assert.equal(desensitizeText(value, { key: KEY }), out);
  assert.notEqual(desensitizeText('S-0002-2345', { key: KEY }), out);
  assert.equal(desensitizeText('', { key: KEY }), '');
});

test('equal length in place: CJK identifiers stay CJK and keep their length', () => {
  const value = '张三';
  const out = desensitizeText(value, { key: KEY });
  assert.equal(out.length, value.length);
  for (const char of out) assert.match(char, /[\u4e00-\u9fa5]/);
});

test('numbers keep their digit width and sign', () => {
  const out = desensitizeNumber(13800001111, { key: KEY });
  assert.equal(String(Math.abs(out)).length, String(13800001111).length);
  assert.equal(desensitizeNumber(-42, { key: KEY }) < 0, true);
  assert.equal(desensitizeNumber(1.5, { key: KEY }), 1.5, 'non-integer values are left alone');
});

test('protected field list matches normalized keys only', () => {
  assert.equal(isProtectedField('patient_id'), true);
  assert.equal(isProtectedField('PatientName'), true);
  assert.equal(isProtectedField('visitCount'), false);
  assert.equal(isProtectedField('note'), false);
  assert.ok(PROTECTED_FIELDS.length > 0);
});

test('log outlet: switch off returns the same value, switch on replaces protected fields only', () => {
  assert.equal(redactForLog(sample, off), sample);
  const redacted = redactForLog(sample, on) as Record<string, unknown>;
  assert.notEqual(redacted, sample);
  assert.notEqual(redacted.patientId, sample.patientId);
  assert.notEqual(redacted.subjectName, sample.subjectName);
  assert.notEqual(redacted.phone, sample.phone);
  assert.equal((redacted.patientId as string).length, sample.patientId.length);
  assert.equal((redacted.phone as string).length, sample.phone.length);
  assert.equal(redacted.visitCount, 3);
  assert.equal(redacted.note, sample.note);
});

test('audit outlet: same replacement rule, wider bounds keep long arrays intact', () => {
  const rows = Array.from({ length: 120 }, (_, index) => ({ subjectId: `S-${index}`, seq: index }));
  const redacted = redactForAudit({ rows }, on) as { rows: Array<Record<string, unknown>> };
  assert.equal(redacted.rows.length, 120);
  assert.equal((redacted.rows[0]?.subjectId as string).length, 'S-0'.length);
  assert.equal(redacted.rows[0]?.seq, 0);
  assert.equal((redactForAudit({ rows }, off) as { rows: unknown[] }).rows.length, 120);
});

test('export outlet: enabled by the same switch and protects nested fields', () => {
  const payload = { items: [{ subjectName: '李四', address: 'road 1' }] };
  const redacted = redactForExport(payload, on) as { items: Array<Record<string, unknown>> };
  assert.equal(redacted.items[0]?.subjectName, desensitizeText('李四', {}));
  assert.equal((redacted.items[0]?.address as string).length, 'road 1'.length);
  assert.equal(redactForExport(payload, off), payload);
});

test('config validation: key closed, boolean required, and deployment config accepts the switch', () => {
  assert.deepEqual(validateDataSecurityConfig({ desensitize: true }), { desensitize: true });
  assert.throws(
    () => validateDataSecurityConfig({ desensitize: true, extra: 1 }),
    (error: unknown) => error instanceof PlatformError
      && error.code === 'PLATFORM_CONFIG_INVALID'
      && error.message.includes('dataSecurity.extra'),
  );
  assert.throws(
    () => validateDataSecurityConfig({ desensitize: 'yes' }),
    (error: unknown) => error instanceof PlatformError
      && error.code === 'PLATFORM_CONFIG_INVALID'
      && error.message.includes('dataSecurity.desensitize'),
  );
  const config = validateConfig({ dataSecurity: { desensitize: true } });
  assert.deepEqual(config.dataSecurity, { desensitize: true });
});
