/** 跨应用接力注册目录：跨应用接力逐个开放（SCN-05）的登记来源。
 *  企业注册接口未接前用部署配置的过渡文件承载：本文件只负责校验配置、解析文档并逐条经内核
 *  registerRelay 累加登记；任何一条不合法即整体拒绝，不做部分加载。 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { resolveControlHome } from '../config.js';
import { PlatformError } from '../registry.js';
import { registerRelay, type RelayRegistration } from './relay-open.js';

/** 接力注册目录文档的 schema 标识。 */
export const RELAY_DIRECTORY_SCHEMA = 'dsh.relay-registrations/1';

/** 跨应用应用标识：与控制面 allowedApps 同一口径（首字符字母数字，其后允许 . _ : / -，最长 160）。 */
const APP_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,159}$/;

/** 接力注册目录来源：登记清单与加载时刻。 */
export interface RelayDirectorySource {
  registrations: RelayRegistration[];
  loadedAt: string;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** 构造 RELAY_DIRECTORY_INVALID：detail 为字段路径与原因，供配置层与调用方定位。 */
const invalid = (path: string, reason: string): PlatformError =>
  new PlatformError('RELAY_DIRECTORY_INVALID', `${path}: ${reason}`);

/** 校验接力注册目录配置：必须是对象、只允许 file 一个键、file 去空白后非空；
 *  不合法抛 PLATFORM_CONFIG_INVALID，detail 为对应键路径（relayDirectory / relayDirectory.<键>）。 */
export const validateRelayDirectoryConfig = (value: unknown): { file: string } => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new PlatformError('PLATFORM_CONFIG_INVALID', 'relayDirectory');
  }
  const config = value as Record<string, unknown>;
  for (const key of Object.keys(config)) {
    if (key !== 'file') {
      throw new PlatformError('PLATFORM_CONFIG_INVALID', `relayDirectory.${key}`);
    }
  }
  // 纯空白路径同样不可用：放行只会把错误推到加载阶段，报成「文件不可读」而非配置非法。
  if (typeof config.file !== 'string' || config.file.trim().length === 0) {
    throw new PlatformError('PLATFORM_CONFIG_INVALID', 'relayDirectory.file');
  }
  return { file: config.file };
};

/** 接力登记条目允许的键，按 RelayRegistration 封闭；多余键一律视为文档写错而拒绝，
 *  不让运营误写的开关（如 enabled）被静默丢弃后登记照样生效。 */
const RELAY_ENTRY_KEYS: ReadonlyArray<keyof RelayRegistration> = [
  'scenarioId', 'fromAppId', 'toAppId', 'openedBy', 'openedAt',
];

/** 校验并解析接力注册目录文档：schema 相等、entries 为数组、条目键封闭，每条按内核 registerRelay
 *  累加登记（字段为空、同应用内接力、同一键重复开放都由内核判定）；任一不满足抛
 *  RELAY_DIRECTORY_INVALID，detail 带第几条与原因。
 *  这里只校验标识符自身的形状；「引用的应用与场景是否已登记」属于装配期校验，留给装配方。 */
export const parseRelayDirectory = (raw: unknown): RelayRegistration[] => {
  if (!isRecord(raw)) throw invalid('directory', '必须是对象');
  if (raw.schema !== RELAY_DIRECTORY_SCHEMA) {
    throw invalid('schema', `schema 必须为 ${RELAY_DIRECTORY_SCHEMA}`);
  }
  if (!Array.isArray(raw.entries)) throw invalid('entries', '必须为数组');
  let registrations: RelayRegistration[] = [];
  raw.entries.forEach((rawEntry, index) => {
    if (!isRecord(rawEntry)) throw invalid(`entries[${index}]`, '必须是对象');
    for (const key of Object.keys(rawEntry)) {
      if (!(RELAY_ENTRY_KEYS as readonly string[]).includes(key)) {
        throw invalid(`entries[${index}].${key}`, '未知键');
      }
    }
    const field = (name: keyof RelayRegistration): string => {
      const value = rawEntry[name];
      if (typeof value !== 'string') throw invalid(`entries[${index}].${name}`, '必须为字符串');
      return value;
    };
    const identifier = (name: 'scenarioId' | 'fromAppId' | 'toAppId'): string => {
      const value = field(name);
      if (!APP_ID_PATTERN.test(value)) throw invalid(`entries[${index}].${name}`, '标识符格式不合法');
      return value;
    };
    const entry: RelayRegistration = {
      scenarioId: identifier('scenarioId'),
      fromAppId: identifier('fromAppId'),
      toAppId: identifier('toAppId'),
      openedBy: field('openedBy'),
      openedAt: field('openedAt'),
    };
    try {
      registrations = registerRelay(registrations, entry);
    } catch (error) {
      if (error instanceof PlatformError) {
        throw invalid(`entries[${index}]`, `${error.code}: ${error.message}`);
      }
      throw error;
    }
  });
  return registrations;
};

/** 配置里的文件路径：绝对路径原样，相对路径按包内统一的 DSH_HOME 口径解析（resolveControlHome），
 *  不按进程 CWD 解析——部署物的位置不该随启动目录漂移。 */
const configuredFile = (file: string): string => resolve(resolveControlHome(), file);

/** 从部署配置指定的 JSON 文件加载接力注册目录源：读文件 → JSON.parse → 解析；
 *  文件读不到或 JSON 解析失败抛 RELAY_DIRECTORY_UNREADABLE（不吞原始原因），文档内容不合法
 *  仍抛 RELAY_DIRECTORY_INVALID。 */
export const loadRelayDirectorySource = (config: { file: string }): RelayDirectorySource => {
  const file = configuredFile(config.file);
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(file, 'utf8'));
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new PlatformError('RELAY_DIRECTORY_UNREADABLE', `${config.file}: ${reason}`);
  }
  return { registrations: parseRelayDirectory(raw), loadedAt: new Date().toISOString() };
};
