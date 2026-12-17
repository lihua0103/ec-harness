/** 受信 IdP/网关的 HTTP 端口（IDN-02）：签发方公钥发现 + 断言验签，异步预取、同步应答。
 *
 *  refresh() 用 await fetch 拉取发现端点并整体替换 verifier 的受信公钥（支持轮换）；启动时
 *  由 enterprise-identity-config await 一次，取不到密钥即拒绝启动。周期刷新由 start() 在
 *  unref 定时器上驱动，失败只保留现有密钥并等下一次轮询，绝不静默替换成空表。接口里的
 *  同步方法 refreshKeys() 实现为「触发一次后台刷新并立即返回」，verifyToken 遇到未知
 *  keyId 原样抛出并同样触发一次后台刷新——轮换按签发方「先发布新公钥、再切换签名」的
 *  标准顺序，平台侧靠启动拉取加周期刷新跟上。同一时刻只允许一个刷新在途。 */
import { createPublicKey, type KeyObject } from 'node:crypto';
import {
  IdentityError,
  verifySignedAssertion,
  type AssertionVerificationOptions,
  type TrustedIssuerKey,
  type VerifiedAssertion,
} from '@ec-clinical/platform-identity';
import type { TrustedAssertion, TrustedIdpPort } from './tenant-channel.js';

export interface IdpHttpResponse {
  readonly status: number;
  json(): Promise<unknown>;
}

/** 标准 `Response` 即满足的最小异步应答契约。 */
export type IdpFetch = (url: string, init: { signal: AbortSignal }) => Promise<IdpHttpResponse>;

export interface HttpIdpPortOptions {
  /** 签发方/网关基址；密钥发现端点为 `${idpUrl}/.well-known/dsh-idp-keys`。 */
  idpUrl: string;
  /** 签发方白名单；缺省（未给或为空）时由 enterprise-identity-config 在首次取钥后补齐。 */
  issuerAllowlist?: readonly string[];
  /** 服务受众；与 verifier.audience 一致，这里只用于文档化端口契约。 */
  audience: string;
  /** 共享验签选项；refresh() 成功后整体替换其中的 trustedKeys。 */
  verifier: AssertionVerificationOptions;
  /** 异步 fetch 替身（测试注入）；缺省走 globalThis.fetch。 */
  fetch?: IdpFetch;
  /** 单次刷新超时毫秒数；缺省 2000。 */
  timeoutMs?: number;
}

/** 可信签发方清单可在运行期更新的企业 IdP 端口。 */
export interface MutableTrustedIdpPort extends TrustedIdpPort {
  setIssuerAllowlist(allowlist: readonly string[]): void;
}

export interface HttpIdpPortHandle {
  port: MutableTrustedIdpPort;
  /** 拉取并替换受信公钥一次；失败不动现有密钥并抛 IDENTITY_IDP_KEYS_UNREACHABLE。 */
  refresh(): Promise<void>;
  /** 周期刷新（unref 定时器）；单次失败保留现有密钥，等下一次轮询。 */
  start(intervalMs: number): void;
  stop(): void;
}

interface IdpKeysPayload {
  issuer: string;
  keys: TrustedIssuerKey[];
}

const DEFAULT_TIMEOUT_MS = 2000;

/** SPKI 的 base64（DER）或 PEM 都接受；其余形态按「取不到答案」处理。 */
function publicKeyOf(raw: unknown, keyId: string): KeyObject {
  if (typeof raw !== 'string' || raw.trim() === '') {
    throw new IdentityError('IDENTITY_IDP_KEYS_UNREACHABLE', `key ${keyId}: publicKey missing`);
  }
  try {
    return raw.startsWith('-----BEGIN')
      ? createPublicKey({ key: raw, format: 'pem' })
      : createPublicKey({ key: Buffer.from(raw, 'base64'), format: 'der', type: 'spki' });
  } catch {
    throw new IdentityError('IDENTITY_IDP_KEYS_UNREACHABLE', `key ${keyId}: publicKey not parseable`);
  }
}

/** 校验发现端点的载荷并转成受信密钥表；任何缺陷都按 IDENTITY_IDP_KEYS_UNREACHABLE 处理。 */
function keysPayloadOf(payload: unknown): IdpKeysPayload {
  if (!payload || typeof payload !== 'object') throw new IdentityError('IDENTITY_IDP_KEYS_UNREACHABLE', 'payload');
  const record = payload as { issuer?: unknown; keys?: unknown };
  if (typeof record.issuer !== 'string' || record.issuer.trim() === '') {
    throw new IdentityError('IDENTITY_IDP_KEYS_UNREACHABLE', 'issuer');
  }
  if (!Array.isArray(record.keys) || record.keys.length === 0) {
    throw new IdentityError('IDENTITY_IDP_KEYS_UNREACHABLE', 'keys');
  }
  const issuer = record.issuer;
  const keys: TrustedIssuerKey[] = record.keys.map((entry, index) => {
    if (!entry || typeof entry !== 'object') throw new IdentityError('IDENTITY_IDP_KEYS_UNREACHABLE', `keys[${index}]`);
    const key = entry as { keyId?: unknown; publicKey?: unknown };
    if (typeof key.keyId !== 'string' || key.keyId.trim() === '') {
      throw new IdentityError('IDENTITY_IDP_KEYS_UNREACHABLE', `keys[${index}].keyId`);
    }
    return { issuer, keyId: key.keyId, publicKey: publicKeyOf(key.publicKey, key.keyId) };
  });
  return { issuer, keys };
}

export function createHttpIdpPort(options: HttpIdpPortOptions): HttpIdpPortHandle {
  const { idpUrl, verifier } = options;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  let allowlist: readonly string[] = options.issuerAllowlist ?? [];
  const doFetch: IdpFetch = options.fetch ?? fetch;
  let inFlight: Promise<void> | undefined;
  let timer: ReturnType<typeof setInterval> | undefined;

  const doRefresh = async (): Promise<void> => {
    let payload: IdpKeysPayload;
    try {
      const response = await doFetch(`${idpUrl}/.well-known/dsh-idp-keys`, { signal: AbortSignal.timeout(timeoutMs) });
      if (response.status !== 200) throw new Error(`status ${response.status}`);
      payload = keysPayloadOf(await response.json());
    } catch (error) {
      // 失败不动现有密钥（不静默换成空表）；启动路径由调用方捕获后拒绝启动。
      throw error instanceof IdentityError
        ? error
        : new IdentityError('IDENTITY_IDP_KEYS_UNREACHABLE', error instanceof Error ? error.message : 'unavailable');
    }
    verifier.trustedKeys = payload.keys; // 整体替换
  };

  const refresh = (): Promise<void> => {
    if (inFlight) return inFlight;
    inFlight = doRefresh().finally(() => {
      inFlight = undefined;
    });
    return inFlight;
  };

  const start = (intervalMs: number): void => {
    stop();
    timer = setInterval(() => {
      // 周期刷新失败只保留现有密钥，等下一次轮询。
      void refresh().catch(() => undefined);
    }, intervalMs);
    timer.unref();
  };

  const stop = (): void => {
    if (timer !== undefined) {
      clearInterval(timer);
      timer = undefined;
    }
  };

  const port: MutableTrustedIdpPort = {
    get issuerAllowlist(): readonly string[] {
      return allowlist;
    },
    setIssuerAllowlist(next: readonly string[]): void {
      allowlist = [...next];
    },
    refreshKeys(): void {
      // 触发一次后台刷新并立即返回；同一时刻只允许一个在途（refresh 内部合并）。
      void refresh().catch(() => undefined);
    },
    verifyToken(token: string | undefined): TrustedAssertion {
      if (typeof token !== 'string') throw new IdentityError('IDENTITY_ASSERTION_MISSING');
      let parsed: unknown;
      try {
        parsed = JSON.parse(token);
      } catch {
        throw new IdentityError('IDENTITY_ASSERTION_INVALID', 'envelope');
      }
      let verified: VerifiedAssertion;
      try {
        verified = verifySignedAssertion(parsed, verifier, Date.now());
      } catch (error) {
        if (error instanceof IdentityError && error.code === 'IDENTITY_ISSUER_UNTRUSTED') {
          // 原样抛出；同时触发一次后台刷新以跟上「先发布新公钥、再切换签名」的轮换。
          void refresh().catch(() => undefined);
        }
        throw error;
      }
      if (!allowlist.includes(verified.issuer)) {
        throw new IdentityError('IDENTITY_ISSUER_UNTRUSTED', verified.issuer);
      }
      return {
        subject: verified.subject,
        orgId: verified.orgId,
        issuer: verified.issuer,
        audience: verified.audience,
        issuedAt: Date.parse(verified.issuedAt),
        expiresAt: Date.parse(verified.expiresAt),
        assertionId: verified.assertionId,
      };
    },
  };

  return { port, refresh, start, stop };
}
