/** schema 策略连接串与库名拼装（纯函数，无环境/IO 读取）：在控制库基址连接串上追加唯一
 *  `options=-c search_path=<schema>` query，并解出基址库名。已有 options / search_path
 *  （大小写、URL 解码后命中、重复或空值）一律明确拒绝；正常查询参数（含重复键与值）与
 *  fragment 原样保留；URL 构造与路径解码失败统一抛静态错误，消息不含原串/凭据，错误对象
 *  不带 input 或 cause。 */
const SAFE_SCHEMA_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const MAX_IDENTIFIER_LENGTH = 63;

export interface ControlSchemaConnectionTarget {
  /** 基址连接串里的库名（解码后；schema 策略下控制面落在应用库）。 */
  database: string;
  /** 追加 `options=-c search_path=<schema>` 后的完整连接串。 */
  connectionString: string;
}

function decodeQueryKey(rawKey: string): string {
  const plusAsSpace = rawKey.replace(/\+/g, ' ');
  try {
    return decodeURIComponent(plusAsSpace);
  } catch {
    return plusAsSpace;
  }
}

/** 解码后键名是否与受保护参数冲突（大小写不敏感；空值同样视为冲突）。 */
function isReservedOptionKey(rawKey: string): boolean {
  const key = decodeQueryKey(rawKey).trim().toLowerCase();
  return key === 'options' || key === 'search_path';
}

function parseBaseUrl(withoutFragment: string): URL {
  try {
    return new URL(withoutFragment);
  } catch {
    throw new Error('控制库基址连接串不是合法 URL，拒绝解析 schema 目标。');
  }
}

function decodeDatabaseName(url: URL): string {
  try {
    return decodeURIComponent(url.pathname.replace(/^\//, ''));
  } catch {
    throw new Error('控制库基址连接串路径无法解码，拒绝解析库名。');
  }
}

export function resolveControlSchemaTarget(baseUrl: string, schema: string): ControlSchemaConnectionTarget {
  if (!SAFE_SCHEMA_RE.test(schema) || schema.length > MAX_IDENTIFIER_LENGTH) {
    throw new Error('控制库 schema 名非法，拒绝拼装连接串。');
  }
  const hashIndex = baseUrl.indexOf('#');
  const withoutFragment = hashIndex === -1 ? baseUrl : baseUrl.slice(0, hashIndex);
  const fragment = hashIndex === -1 ? '' : baseUrl.slice(hashIndex);
  const url = parseBaseUrl(withoutFragment);
  const queryIndex = withoutFragment.indexOf('?');
  const rawQuery = queryIndex === -1 ? '' : withoutFragment.slice(queryIndex + 1);
  if (rawQuery !== '') {
    for (const pair of rawQuery.split('&')) {
      if (pair === '') continue;
      const eqIndex = pair.indexOf('=');
      const rawKey = eqIndex === -1 ? pair : pair.slice(0, eqIndex);
      if (isReservedOptionKey(rawKey)) {
        throw new Error('控制库基址连接串已包含冲突查询参数（options 或 search_path），拒绝追加 search_path。');
      }
    }
  }
  const database = decodeDatabaseName(url);
  const option = `options=${encodeURIComponent(`-c search_path=${schema}`)}`;
  const separator = queryIndex === -1 || rawQuery === '' || rawQuery.endsWith('&') ? (queryIndex === -1 ? '?' : '') : '&';
  return { database, connectionString: `${withoutFragment}${separator}${option}${fragment}` };
}

/** 兼容旧调用：仅取连接串部分。 */
export function withControlSchemaSearchPath(baseUrl: string, schema: string): string {
  return resolveControlSchemaTarget(baseUrl, schema).connectionString;
}
