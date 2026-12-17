/** 企业身份的部署装配：一份部署配置 → 失败关闭的 IdentityRuntimeConfig + 受信 IdP 端口。
 *
 *  缺 audience / idpUrl / revocationUrl 任一项都拒绝启动（IDENTITY_ENTERPRISE_CONFIG_INVALID）。
 *  装配时 await 一次密钥刷新和一次吊销快照刷新：签发方或撤销端点不可达都是拒绝启动，
 *  不是降级启动（IDN-02）。start() 同时启动两个周期刷新（密钥默认 60 秒、吊销默认 5 秒，
 *  unref 定时器），让密钥轮换与撤权变化持续跟上；stop() 一并停掉。 */
import {
  createHttpRevocationSource,
  IdentityError,
  InMemoryReplayGuard,
  type AssertionVerificationOptions,
  type IdentityRuntimeConfig,
} from '@ec-clinical/platform-identity';
import { createHttpIdpPort, type IdpFetch, type HttpIdpPortHandle } from './http-idp-port.js';
import type { TrustedIdpPort } from './tenant-channel.js';

export interface EnterpriseIdentityConfigInput {
  /** 本服务声明并校验的受众。 */
  audience: string;
  /** 签发方/网关基址（密钥发现挂在其 /.well-known/dsh-idp-keys）。 */
  idpUrl: string;
  /** 签发方白名单；未给时用密钥发现返回的 issuer。 */
  issuerAllowlist?: readonly string[];
  /** 撤销清单端点（GET，回答 {"revoked": [{issuer, assertionId?, subject, orgId}]}）。 */
  revocationUrl: string;
  /** 异步 fetch 替身（测试注入）；同时用于密钥发现与吊销快照。 */
  fetch?: IdpFetch;
  /** 两个 HTTP 端点共用的单次刷新超时毫秒数；缺省 2000。 */
  timeoutMs?: number;
}

export interface ResolvedEnterpriseIdentity {
  runtime: IdentityRuntimeConfig;
  idp: TrustedIdpPort;
  /** 启动密钥与吊销快照的周期刷新（密钥 60 秒、吊销 5 秒）。 */
  start(): void;
  stop(): void;
}

const KEY_REFRESH_INTERVAL_MS = 60_000;
const REVOCATION_REFRESH_INTERVAL_MS = 5_000;
const DEFAULT_TIMEOUT_MS = 2000;

export async function resolveEnterpriseIdentityConfig(input: EnterpriseIdentityConfigInput): Promise<ResolvedEnterpriseIdentity> {
  const missing: string[] = [];
  if (typeof input?.audience !== 'string' || input.audience.trim() === '') missing.push('audience');
  if (typeof input?.idpUrl !== 'string' || input.idpUrl.trim() === '') missing.push('idpUrl');
  if (typeof input?.revocationUrl !== 'string' || input.revocationUrl.trim() === '') missing.push('revocationUrl');
  if (missing.length > 0) throw new IdentityError('IDENTITY_ENTERPRISE_CONFIG_INVALID', missing.join(','));

  const timeoutMs = input.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const fetchOverride = input.fetch !== undefined ? { fetch: input.fetch } : {};
  const revocation = createHttpRevocationSource({ url: input.revocationUrl, timeoutMs, ...fetchOverride });
  const verifier: AssertionVerificationOptions = {
    audience: input.audience,
    trustedKeys: [], // 由下方首次密钥刷新填充
    replay: new InMemoryReplayGuard(),
    revocations: revocation.source,
  };
  const portHandle: HttpIdpPortHandle = createHttpIdpPort({
    idpUrl: input.idpUrl,
    audience: input.audience,
    verifier,
    timeoutMs,
    ...fetchOverride,
    ...(input.issuerAllowlist !== undefined ? { issuerAllowlist: input.issuerAllowlist } : {}),
  });
  // 任一启动刷新失败即装配失败，调用方拒绝启动（失败关闭）。
  await portHandle.refresh();
  await revocation.refresh();
  if (input.issuerAllowlist === undefined) {
    portHandle.port.setIssuerAllowlist([...new Set(verifier.trustedKeys.map((key) => key.issuer))]);
  }
  return {
    runtime: { mode: 'enterprise', verifier },
    idp: portHandle.port,
    start(): void {
      portHandle.start(KEY_REFRESH_INTERVAL_MS);
      revocation.start(REVOCATION_REFRESH_INTERVAL_MS);
    },
    stop(): void {
      portHandle.stop();
      revocation.stop();
    },
  };
}
