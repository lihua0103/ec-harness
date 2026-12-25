/** ENG-04 / REG-15：dataSecurity 脱敏开关的单一实现点。
 *
 *  作用边界（三出口 + 一条不变量）：
 *  - 日志：`redactForLog`，有界深度与数组长度，只留排障所需；
 *  - 审计：`redactForAudit`，深度更大，审计细节不被截断；
 *  - 导出：`redactForExport`，最宽，导出物落盘前统一过一道；
 *  - 业务数据本身不脱敏：开关只作用于出口侧，读取、计算、写回原样，避免业务语义被改写。
 *
 *  脱敏形态（硬性要求）：等长原位替换——同一位置换成同类字符（数字→数字、字母→字母、
 *  汉字→汉字），不添加括号、类别前缀、哈希代号或星号；长度与分隔符位置不变，输出可直接
 *  顶替原字段值。映射由密钥驱动的字节流决定：同一进程内同一输入稳定可对齐，密钥缺省为
 *  进程级随机值，重启后不可逆。
 */
import { createHash, randomBytes } from 'node:crypto';
import { PlatformError } from '../registry.js';

/** 部署级开关：开启后三类出口对受保护字段做等长原位替换；关闭时出口原样返回。 */
export interface DataSecurityConfig {
  readonly desensitize: boolean;
}

/** 进程级缺省开关的环境变量名；显式配置优先于它。 */
export const DATA_SECURITY_ENV = 'PLATFORM_DATA_SECURITY_DESENSITIZE';

/** 映射密钥的部署注入环境变量名（C-22）：设置后进程缺省密钥由它派生，跨进程/重启映射一致；
 *  未设置保持进程级随机值（非生产部署的既有行为）。 */
export const DATA_SECURITY_KEY_ENV = 'PLATFORM_DATA_SECURITY_KEY';

/** 缺省开关（C-22）：生产缺省开启（出口脱敏 fail-closed），非生产保持关闭以不改变既有开发行为。 */
export const DEFAULT_DATA_SECURITY_CONFIG: DataSecurityConfig = Object.freeze({
  desensitize: process.env.NODE_ENV === 'production',
});

/** 键名归一化：小写、去掉 `_` 与 `-` 后精确比对。 */
const normalizeKey = (key: string): string => key.toLowerCase().replace(/[_-]/g, '');

/** 受试者级标识与联系方式字段。清单刻意收窄：只列标识，不收业务指标，避免把可读的
 *  业务字段一起改掉；字段名归一化后精确匹配，不做前缀/模糊匹配。 */
export const PROTECTED_FIELDS: readonly string[] = Object.freeze([
  'patientname',
  'patientid',
  'patientno',
  'subjectname',
  'subjectid',
  'subjectno',
  'subjectcode',
  'initials',
  'birthdate',
  'dob',
  'phone',
  'mobile',
  'telephone',
  'email',
  'idcard',
  'idnumber',
  'nationalid',
  'address',
  'homeaddress',
]);

const PROTECTED_KEYS: ReadonlySet<string> = new Set(PROTECTED_FIELDS.map(normalizeKey));

/** 字段名是否受保护（归一化后精确匹配）。 */
export const isProtectedField = (field: string): boolean => PROTECTED_KEYS.has(normalizeKey(field));

export interface DesensitizerOptions {
  /** 映射密钥；缺省用进程级随机密钥（重启后不可逆）。测试注入固定值以复现输出。 */
  readonly key?: string | Buffer;
}

const DEFAULT_KEY = randomBytes(32);

/** CR-03：生产缺钥告警文本——生产（NODE_ENV=production）且未注入 DATA_SECURITY_KEY_ENV 时，
 *  进程缺省密钥退化为随机值，脱敏映射跨进程/重启不一致。非生产或已注入返回 null。纯函数，便于测试。 */
export function productionDataSecurityKeyWarning(env: NodeJS.ProcessEnv = process.env): string | null {
  if (env.NODE_ENV !== 'production') return null;
  if (env[DATA_SECURITY_KEY_ENV]?.trim()) return null;
  return `PLATFORM_DATA_SECURITY: ${DATA_SECURITY_KEY_ENV} is not set in production; the default redaction key falls back to a per-process random value, so field mappings are not stable across processes or restarts. Inject ${DATA_SECURITY_KEY_ENV} for consistent reversible redaction.`;
}

/** 进程缺省密钥（C-22）：优先取部署注入的 DATA_SECURITY_KEY_ENV（派生稳定，跨进程/重启
 *  映射一致）；未注入保持进程级随机值。首次取定后缓存，进程内不再随环境变量漂移。
 *  CR-03：生产未注入时首次取定即发一次进程告警，缺钥不再静默。 */
let resolvedDefaultKey: Buffer | undefined;
const defaultKey = (): Buffer => {
  if (resolvedDefaultKey === undefined) {
    const injected = process.env[DATA_SECURITY_KEY_ENV];
    resolvedDefaultKey = injected === undefined || injected.trim() === ''
      ? DEFAULT_KEY
      : createHash('sha256').update(injected.trim()).digest();
    const warning = productionDataSecurityKeyWarning();
    if (warning !== null) process.emitWarning(warning);
  }
  return resolvedDefaultKey;
};

/** 密钥归一到 32 字节摘要；调用方只给密钥材料，不给字节流。 */
const keyBytes = (key: string | Buffer | undefined): Buffer =>
  key === undefined ? defaultKey() : createHash('sha256').update(key).digest();

/** 按 (密钥, 整串, 块序号) 派生字节流：同一输入稳定，块与块之间互不相关。 */
const keystream = (key: Buffer, value: string): ((index: number) => number) => {
  const blocks = new Map<number, Buffer>();
  const blockAt = (block: number): Buffer => {
    let bytes = blocks.get(block);
    if (bytes === undefined) {
      bytes = createHash('sha256')
        .update(key)
        .update('\u0000')
        .update(value, 'utf8')
        .update(`\u0000${block}`)
        .digest();
      blocks.set(block, bytes);
    }
    return bytes;
  };
  return (index: number) => blockAt(Math.floor(index / 32))[index % 32];
};

const CJK_FIRST = 0x4e00;
const CJK_LAST = 0x9fa5;

/** 同类字符替换：数字/大小写字母/基本汉字区各自成类，返回 undefined 表示该类不覆盖。
 *  派生值恰好等于原字符时在同类内顺移一位：否则短标识（如 `S-9`）会有约 1/260 的概率
 *  整串原样返回，等于开关打开却没脱敏。顺移仍等长、同类、对同一 (key, value) 稳定。 */
const sameClassChar = (code: number, byte: number, second: number): string | undefined => {
  const sameClass = (base: number, span: number, raw: number): string => {
    let offset = raw % span;
    if (base + offset === code) offset = (offset + 1) % span;
    return String.fromCharCode(base + offset);
  };
  if (code >= 0x30 && code <= 0x39) return sameClass(0x30, 10, byte);
  if (code >= 0x61 && code <= 0x7a) return sameClass(0x61, 26, byte);
  if (code >= 0x41 && code <= 0x5a) return sameClass(0x41, 26, byte);
  if (code >= CJK_FIRST && code <= CJK_LAST) {
    return sameClass(CJK_FIRST, CJK_LAST - CJK_FIRST + 1, (byte << 8) | second);
  }
  return undefined;
};

/** 等长原位替换一段文本。
 *  入参：value 待替换文本；options.key 可选映射密钥。
 *  返回：与 value 等长、分隔符与标点位置不变的替换结果；空串原样返回。
 *  不变量：长度严格相等；不引入括号、星号、前缀或代号；同一 (key, value) 输出稳定。
 *  边界：基本多文种平面之外的字符（代理对）不在标识材料内，原样保留。 */
export function desensitizeText(value: string, options?: DesensitizerOptions): string {
  if (value === '') return value;
  const byteAt = keystream(keyBytes(options?.key), value);
  let out = '';
  for (let index = 0; index < value.length; ) {
    const code = value.codePointAt(index) as number;
    const width = code > 0xffff ? 2 : 1;
    const byte = byteAt(index);
    let replacement = width === 1 ? sameClassChar(code, byte, byteAt(index + 1)) : undefined;
    if (replacement === undefined && width === 1) {
      // 其他文种字母与数字也做同类替换，避免非 ASCII 标识原样漏出；标点与分隔符保留。
      const char = value[index] as string;
      if (/\p{L}/u.test(char)) replacement = String.fromCharCode(0x61 + (byte % 26));
      else if (/\p{N}/u.test(char)) replacement = String.fromCharCode(0x30 + (byte % 10));
    }
    out += replacement ?? value.slice(index, index + width);
    index += width;
  }
  return out;
}

/** 数值型受保护字段的等长替换：逐位替换，首位避开 0 以免十进制位宽变化；符号保留。
 *  非有限数或非安全整数原样返回（数值语义优先于脱敏，调用方应按字符串存标识）。 */
export function desensitizeNumber(value: number, options?: DesensitizerOptions): number {
  if (!Number.isSafeInteger(value)) return value;
  const negative = value < 0;
  const digits = String(Math.abs(value));
  const byteAt = keystream(keyBytes(options?.key), digits);
  let out = '';
  for (let index = 0; index < digits.length; index += 1) {
    out += String(index === 0 ? 1 + (byteAt(index) % 9) : byteAt(index) % 10);
  }
  const result = Number(out);
  return negative ? -result : result;
}

/** 出口的遍历上界：日志最小、导出最宽，审计居中。 */
interface RedactBounds {
  readonly depth: number;
  readonly maxArray: number;
}

const OUTLET_BOUNDS: Record<'log' | 'audit' | 'export', RedactBounds> = {
  log: { depth: 4, maxArray: 50 },
  audit: { depth: 8, maxArray: 200 },
  export: { depth: 16, maxArray: 1000 },
};

/** 递归替换受保护字段；越界给结构化标记（沿用既有日志约定），不静默截断。 */
const redactNode = (
  value: unknown,
  bounds: RedactBounds,
  depth: number,
  seen: WeakSet<object>,
  protect: boolean,
): unknown => {
  if (protect) {
    if (typeof value === 'string') return desensitizeText(value);
    if (typeof value === 'number') return desensitizeNumber(value);
  }
  if (value === null || typeof value !== 'object') return value;
  if (depth >= bounds.depth) return '[depth]';
  if (seen.has(value)) return '[cycle]';
  seen.add(value);
  if (Array.isArray(value)) {
    return value.slice(0, bounds.maxArray).map((item) => redactNode(item, bounds, depth + 1, seen, protect));
  }
  const out: Record<string, unknown> = {};
  for (const [field, item] of Object.entries(value as Record<string, unknown>)) {
    out[field] = redactNode(item, bounds, depth + 1, seen, protect || isProtectedField(field));
  }
  return out;
};

const redactFor = (outlet: keyof typeof OUTLET_BOUNDS, value: unknown, config?: DataSecurityConfig): unknown => {
  if (!isDesensitizationEnabled(config)) return value;
  return redactNode(value, OUTLET_BOUNDS[outlet], 0, new WeakSet<object>(), false);
};

/** 日志出口：受保护字段等长原位替换，深度/数组有界。
 *  入参：value 待写日志的字段对象；config 部署开关（缺省读环境变量，再缺省关闭）。
 *  返回：开关关闭时原值（引用不变）；开启时替换后的新对象，非受保护字段原样。 */
export function redactForLog(value: unknown, config?: DataSecurityConfig): unknown {
  return redactFor('log', value, config);
}

/** 审计出口：与日志同一替换规则，但深度与数组上限更宽，避免审计细节被截断。 */
export function redactForAudit(value: unknown, config?: DataSecurityConfig): unknown {
  return redactFor('audit', value, config);
}

/** 导出出口：最宽上界；导出物落盘/交付前统一过一道，业务数据本身不经过这里。 */
export function redactForExport(value: unknown, config?: DataSecurityConfig): unknown {
  return redactFor('export', value, config);
}

const TRUE_FLAGS: ReadonlySet<string> = new Set(['1', 'true', 'yes', 'on']);
const FALSE_FLAGS: ReadonlySet<string> = new Set(['0', 'false', 'no', 'off']);

/** 环境变量开关（C-22）：未设置返回 undefined；无法识别显式抛 PLATFORM_CONFIG_INVALID——
 *  配置错误静默回落关闭会让受保护字段原样漏出（fail-open），不允许。 */
const envFlag = (): boolean | undefined => {
  const raw = process.env[DATA_SECURITY_ENV];
  if (raw === undefined) return undefined;
  const value = raw.trim().toLowerCase();
  if (TRUE_FLAGS.has(value)) return true;
  if (FALSE_FLAGS.has(value)) return false;
  throw new PlatformError('PLATFORM_CONFIG_INVALID', `${DATA_SECURITY_ENV}=${raw}`);
};

/** 开关判定：显式配置优先，其次环境变量，最后缺省关闭。 */
export function isDesensitizationEnabled(config?: DataSecurityConfig): boolean {
  if (config !== undefined) return config.desensitize;
  return envFlag() ?? false;
}

/** 归一化开关配置（装配期调用）：把环境变量缺省折进对象，服务层只持有一个明确布尔。 */
export function resolveDataSecurityConfig(config?: DataSecurityConfig): DataSecurityConfig {
  return { desensitize: isDesensitizationEnabled(config) };
}

/** 配置形状校验（键封闭为 `desensitize`，取值必须是布尔）：拒绝按未知键/坏类型给出键路径。 */
export function validateDataSecurityConfig(value: unknown): DataSecurityConfig {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new PlatformError('PLATFORM_CONFIG_INVALID', 'dataSecurity');
  }
  const spec = value as Record<string, unknown>;
  for (const key of Object.keys(spec)) {
    if (key !== 'desensitize') {
      throw new PlatformError('PLATFORM_CONFIG_INVALID', `dataSecurity.${key}`);
    }
  }
  if (typeof spec.desensitize !== 'boolean') {
    throw new PlatformError('PLATFORM_CONFIG_INVALID', 'dataSecurity.desensitize');
  }
  return { desensitize: spec.desensitize };
}
