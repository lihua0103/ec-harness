/** Host half of the enterprise workbench plugin (T02/T06/T10).
 *
 *  The native WebUI owns `/api/*`, so the enterprise control-plane API is exposed under a
 *  dedicated prefix instead of colliding with the Gateway. This half registers one prefix route
 *  that proxies to the control plane reachable at `PLATFORM_WORKBENCH_CONTROL_URL`; when no target
 *  is configured it answers 503 with an honest code rather than pretending the API exists.
 *
 *  Reads and the enterprise operations the workbench page needs (create Work, save draft, start a
 *  run, answer a native question, set a model preference) are forwarded. The proxy never accepts a
 *  client-supplied URL, refuses a cross-origin browser write, refuses a `..` path segment, and
 *  forwards the client's Authorization/Cookie headers only to the configured origin. It does not
 *  decode the protocol into a second chat event stream.
 */
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-host-webserver'
import { Readable } from 'node:stream'
import { finished } from 'node:stream/promises'
import type { IncomingMessage } from 'node:http'
import { routeSyncCapability, saveModelRoutes, syncHostDefaultModel } from './model-route-host.js'
import type { ModelRouteDraft } from './model-route-sync.js'

export const name = 'ec-platform-workbench-host'
export const inject = ['webServer']

/** Absolute path prefix this plugin claims on the native server. */
export const CONTROL_PREFIX = '/platform-workbench'

/** 平台保存模型路由的宿主路径（与代理同前缀，前端不需要第二个地址）。 */
export const MODEL_ROUTE_PATH = `${CONTROL_PREFIX}/api/model-routes`

/** 把目录选择项同步到宿主默认模型（agent-default-model）的路径。 */
export const MODEL_ROUTE_DEFAULT_PATH = `${CONTROL_PREFIX}/api/model-routes/default`

/** Methods the workbench page needs; anything else is refused before a socket is opened.
 *  PATCH is deliberately not in this list: it is admitted only for one exact Work detail path. */
export const ALLOWED_METHODS = ['GET', 'HEAD', 'POST', 'PUT'] as const

/** Exact Work detail path below the proxy prefix: one non-empty safe id, no sub-path, no trailing slash.
 *  Collaboration updates (`PATCH /api/works/<id>`) are the only non-listed method the proxy accepts. */
export function workDetailPatchPath(pathname: string): boolean {
  const base = `${CONTROL_PREFIX}/api/works/`
  if (!pathname.startsWith(base)) return false
  const id = pathname.slice(base.length)
  if (!id || id.includes('/')) return false
  // Same decoding rules as every other proxied path; a Work id never needs a control character.
  if (!safeProxiedPath(pathname)) return false
  try {
    const decoded = decodeURIComponent(id)
    return decoded.length > 0 && !/[\u0000-\u001f\u007f]/.test(decoded)
  } catch {
    return false
  }
}

/** ALLOW header for one proxied path: the global list, plus PATCH only on the Work detail path. */
export function allowedMethodsFor(pathname: string): string {
  const base = ALLOWED_METHODS.join(', ')
  return workDetailPatchPath(pathname) ? `${base}, PATCH` : base
}

/** Hard cap for one enterprise request body; the control plane enforces its own limit too. */
export const MAX_PROXY_BODY = 1024 * 1024

/** 控制面代理等待上游响应头的默认超时（毫秒）。 */
export const DEFAULT_UPSTREAM_TIMEOUT_MS = 30_000

/** 解析可配置的上游超时（毫秒）：未配置或非法值回落默认值，不因配置缺失无限等待。 */
export function upstreamTimeoutMs(
  raw: string | undefined = process.env.PLATFORM_WORKBENCH_UPSTREAM_TIMEOUT_MS,
): number {
  if (raw === undefined || raw.trim() === '') return DEFAULT_UPSTREAM_TIMEOUT_MS
  const parsed = Number(raw)
  return Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_UPSTREAM_TIMEOUT_MS
}

const target = (): URL | null => {
  const raw = process.env.PLATFORM_WORKBENCH_CONTROL_URL
  if (!raw) return null
  try {
    const url = new URL(raw)
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null
    if (url.username || url.password || url.search) return null
    return url
  } catch {
    return null
  }
}

/** 控制面授权预检地址：按控制面根路径拼接，不含本宿主的代理前缀。 */
export function modelAuthorizationUrl(configured: URL): URL {
  return new URL('/api/models/authorization', configured)
}

/** H01-03：宿主写模型路由前的授权预检请求（GET 控制面 /api/models/authorization）。
 *  无管理权主体 → 控制面 403；宿主据此在零写入前拒绝。
 *  只转发调用方自己的凭据（authorization/cookie），路径按控制面根路径拼接（不含代理前缀）。 */
async function proxyFetch(configured: URL, url: URL, headers: Record<string, string>): Promise<{ ok: boolean; status: number }> {
  try {
    const response = await fetch(url, { method: 'GET', headers: { accept: 'application/json', ...headers } })
    return { ok: response.ok, status: response.status }
  } catch {
    return { ok: false, status: 502 }
  }
}

/** 只转发控制面识别身份所需的头；不把请求正文相关头或任意头带过去。
 *  W-01：`x-dsh-*` 一律不从入站请求复制——那是客户端可伪造的主体断言；身份只来自
 *  凭据本身（authorization/cookie）经控制面鉴权器核实（控制面也把这类头按可伪造剥离，
 *  见 platform-control 的 stripExternalPrincipalHeaders）。导出仅为单元测试。 */
export function controlIdentityHeaders(req: IncomingMessage): Record<string, string> {
  const out: Record<string, string> = {}
  for (const name of ['authorization', 'cookie']) {
    const value = req.headers[name]
    if (typeof value === 'string' && value) out[name] = value
  }
  return out
}

/** Build the upstream request URL from the incoming path, dropping the proxy prefix.
 *  Leading slashes are collapsed to exactly one so a `//host` path cannot resolve as a
 *  protocol-relative URL on a different origin. */
export function upstreamUrl(configured: URL, pathname: string, search: string): URL {
  const rest = pathname.startsWith(CONTROL_PREFIX) ? pathname.slice(CONTROL_PREFIX.length) : pathname
  const normalised = '/' + rest.replace(/^\/+/, '')
  return new URL(normalised + search, configured)
}

/** A proxied path may not escape the control plane's own route space. */
export function safeProxiedPath(pathname: string): boolean {
  if (pathname.includes('\0') || pathname.includes('\\')) return false
  for (const segment of pathname.split('/')) {
    let decoded: string
    try {
      decoded = decodeURIComponent(segment)
    } catch {
      return false
    }
    // Refuse any decoded separator or parent marker, including an encoded `..%2f` segment.
    if (decoded === '.' || decoded.includes('..') || decoded.includes('/') || decoded.includes('\\')) return false
  }
  return true
}

/**
 * A browser write must come from this very origin. Requests without an Origin header (a
 * same-origin GET, a CLI probe) are allowed only when the browser's own `sec-fetch-site` does
 * not say cross-site; a foreign Origin is always refused.
 */
export function writeOriginAllowed(request: { headers: Headers }): boolean {
  if (request.headers.get('sec-fetch-site') === 'cross-site') return false
  const origin = request.headers.get('origin')
  if (!origin) return true
  try {
    return new URL(origin).host === request.headers.get('host')
  } catch {
    return false
  }
}

/** Copy only readable header values from Node's request into a Fetch Headers bag. */
export function nodeHeaders(req: IncomingMessage): Headers {
  const headers = new Headers()
  for (const [name, value] of Object.entries(req.headers)) {
    if (value === undefined) continue
    for (const item of Array.isArray(value) ? value : [value]) headers.append(name, item)
  }
  return headers
}

/** Read one request body with the proxy's hard cap; never buffer an unbounded upload. */
export function readBody(req: IncomingMessage): Promise<Buffer> {
  return new Promise((resolveBody, reject) => {
    const chunks: Buffer[] = []
    let size = 0
    req.on('data', (chunk: Buffer) => {
      size += chunk.length
      if (size > MAX_PROXY_BODY) {
        reject(new Error('REQUEST_TOO_LARGE'))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => resolveBody(Buffer.concat(chunks)))
    req.on('error', reject)
  })
}

/** Forward only caller credentials and content headers to the configured control origin; never to a client URL. */
export function forwardedHeaders(incoming: Headers): Headers {
  const headers = new Headers()
  for (const key of ['authorization', 'cookie', 'accept', 'content-type']) {
    const value = incoming.get(key)
    if (value) headers.set(key, value)
  }
  return headers
}

/** Response headers a sealed-artifact download needs; everything else is re-derived locally. */
export function forwardedResponseHeaders(incoming: Headers): Headers {
  const headers = new Headers()
  headers.set('content-type', incoming.get('content-type') ?? 'application/json; charset=utf-8')
  for (const key of ['content-disposition', 'content-length', 'etag', 'last-modified']) {
    const value = incoming.get(key)
    if (value) headers.set(key, value)
  }
  headers.set('cache-control', 'no-store')
  headers.set('x-content-type-options', 'nosniff')
  return headers
}

export function apply(ctx: Context): void {
  // A `handler` route owns the full response lifecycle and therefore accepts POST/PUT; a
  // `resource` route is deliberately limited to GET/HEAD by the native web server, which would make
  // every enterprise operation unreachable. The handler still forwards only this plugin's prefix.
  ctx.effect(() => ctx.webServer.register({
    kind: 'prefix',
    path: CONTROL_PREFIX,
    handler: async (req, res): Promise<void> => {
      const method = (req.method ?? 'GET').toUpperCase();
      const reply = (status: number, code: string, extra: Record<string, string> = {}): void => {
        const text = JSON.stringify({ ok: false, code });
        res.writeHead(status, {
          'content-type': 'application/json; charset=utf-8',
          'content-length': String(Buffer.byteLength(text)),
          'cache-control': 'no-store',
          ...extra,
        });
        res.end(text);
      };
      const targetUrl = new URL(req.url ?? '/', `http://${req.headers.host ?? '127.0.0.1'}`);
      const patchWorkDetail = method === 'PATCH' && workDetailPatchPath(targetUrl.pathname);
      if (!(ALLOWED_METHODS as readonly string[]).includes(method) && !patchWorkDetail) {
        reply(405, 'METHOD_NOT_ALLOWED', { allow: allowedMethodsFor(targetUrl.pathname) });
        return;
      }
      if (!safeProxiedPath(targetUrl.pathname)) {
        reply(400, 'PROXY_PATH_INVALID');
        return;
      }
      if (method !== 'GET' && method !== 'HEAD' && !writeOriginAllowed({ headers: nodeHeaders(req) })) {
        // A cross-site page must not create Works or spend the employee's execution budget.
        reply(403, 'CROSS_ORIGIN_REFUSED');
        return;
      }
      const configured = target();
      if (!configured) {
        // No control plane wired: report the truth instead of a fabricated API.
        reply(503, 'CONTROL_PLANE_UNCONFIGURED');
        return;
      }
      // 模型路由保存是本宿主自己的动作：写凭据 + 写 llm-pi-ai providers + 派生目录回控制面。
      if (targetUrl.pathname === MODEL_ROUTE_PATH) {
        if (method !== 'POST') {
          reply(405, 'METHOD_NOT_ALLOWED', { allow: 'POST' });
          return;
        }
        // H01-03：写前授权预检（model.register 门禁），无管理权主体→403，宿主零写入。
        const identity = controlIdentityHeaders(req);
        const auth = await proxyFetch(configured, modelAuthorizationUrl(configured), identity);
        if (!auth.ok) {
          reply(auth.status === 401 ? 401 : 403, 'CROSS_ORIGIN_REFUSED');
          return;
        }
        const capability = routeSyncCapability(ctx);
        if (!capability.available) {
          reply(501, 'MODEL_ROUTE_UNAVAILABLE', { 'x-sync-reason': encodeURIComponent(capability.reason ?? '') });
          return;
        }
        try {
          const raw = await readBody(req);
          const parsed = JSON.parse(raw.toString('utf8')) as { draft?: ModelRouteDraft; apiKey?: string; setDefault?: boolean };
          if (!parsed?.draft) {
            reply(400, 'REQUEST_JSON_INVALID');
            return;
          }
          const outcome = await saveModelRoutes(ctx, {
            draft: parsed.draft,
            ...(typeof parsed.apiKey === 'string' ? { apiKey: parsed.apiKey } : {}),
            ...(parsed.setDefault === true ? { setDefault: true } : {}),
            controlUrl: configured,
            authHeaders: identity,
          });
          const text = JSON.stringify({ ok: true, ...outcome });
          res.writeHead(200, {
            'content-type': 'application/json; charset=utf-8',
            'content-length': String(Buffer.byteLength(text)),
            'cache-control': 'no-store',
          });
          res.end(text);
        } catch (error) {
          reply(502, 'MODEL_ROUTE_FAILED', {
            'x-sync-reason': encodeURIComponent(error instanceof Error ? error.message : 'unknown'),
          });
        }
        return;
      }
      // 平台「设为默认」同步到宿主 agent-default-model：原生会话菜单与执行端默认据此生效。
      if (targetUrl.pathname === MODEL_ROUTE_DEFAULT_PATH) {
        if (method !== 'PUT') {
          reply(405, 'METHOD_NOT_ALLOWED', { allow: 'PUT' });
          return;
        }
        // H01-03：写前授权预检（model.register 门禁），无管理权主体→403，宿主零写入。
        const identity = controlIdentityHeaders(req);
        const auth = await proxyFetch(configured, modelAuthorizationUrl(configured), identity);
        if (!auth.ok) {
          reply(auth.status === 401 ? 401 : 403, 'CROSS_ORIGIN_REFUSED');
          return;
        }
        try {
          const raw = await readBody(req);
          const parsed = JSON.parse(raw.toString('utf8')) as { selectionId?: string };
          if (typeof parsed?.selectionId !== 'string' || !parsed.selectionId) {
            reply(400, 'REQUEST_JSON_INVALID');
            return;
          }
          const outcome = await syncHostDefaultModel(ctx, { selectionId: parsed.selectionId, controlUrl: configured, authHeaders: identity });
          const text = JSON.stringify(outcome);
          res.writeHead(200, {
            'content-type': 'application/json; charset=utf-8',
            'content-length': String(Buffer.byteLength(text)),
            'cache-control': 'no-store',
          });
          res.end(text);
        } catch (error) {
          reply(502, 'MODEL_ROUTE_FAILED', {
            'x-sync-reason': encodeURIComponent(error instanceof Error ? error.message : 'unknown'),
          });
        }
        return;
      }
      let body: Buffer | undefined;
      if (method !== 'GET' && method !== 'HEAD') {
        const length = Number(req.headers['content-length'] ?? '0');
        if (Number.isFinite(length) && length > MAX_PROXY_BODY) {
          reply(413, 'REQUEST_TOO_LARGE');
          return;
        }
        try {
          body = await readBody(req);
        } catch (error) {
          reply(413, error instanceof Error && error.message === 'REQUEST_TOO_LARGE' ? 'REQUEST_TOO_LARGE' : 'REQUEST_INVALID');
          return;
        }
      }
      const abort = new AbortController();
      let clientAborted = false;
      const onClose = (): void => {
        if (!res.writableFinished) {
          clientAborted = true;
          abort.abort();
        }
      };
      res.on('close', onClose);
      if (res.destroyed) {
        clientAborted = true;
        abort.abort();
      }
      // 上游超时只覆盖「连上并收到响应头」这段：响应开始流式回传后由客户端断开负责取消。
      // 控制面过载期间不做 GET 自动重试：失败一次就如实回传，是否重试由调用方决定。
      let upstreamTimedOut = false;
      let timeoutTimer: ReturnType<typeof setTimeout> | undefined = setTimeout(() => {
        upstreamTimedOut = true;
        abort.abort();
      }, upstreamTimeoutMs());
      const clearUpstreamTimer = (): void => {
        if (timeoutTimer !== undefined) {
          clearTimeout(timeoutTimer);
          timeoutTimer = undefined;
        }
      };
      try {
        const upstream = await fetch(upstreamUrl(configured, targetUrl.pathname, targetUrl.search), {
          method,
          headers: forwardedHeaders(nodeHeaders(req)),
          ...(body === undefined ? {} : { body: new Uint8Array(body) }),
          signal: abort.signal,
        });
        clearUpstreamTimer();
        const headers = forwardedResponseHeaders(upstream.headers);
        res.writeHead(upstream.status, Object.fromEntries(headers.entries()));
        if (upstream.body === null) {
          const ended = finished(res, { cleanup: true });
          res.end();
          await ended;
        } else {
          // Unlike a fire-and-forget pipe, both ends settle before the disconnect
          // listener is removed. finished(cleanup) also removes its own listeners.
          const source = Readable.fromWeb(upstream.body as never);
          const ends = [finished(source, { cleanup: true }), finished(res, { cleanup: true })];
          try {
            source.pipe(res);
            await Promise.all(ends);
          } catch (error) {
            abort.abort();
            source.destroy();
            res.destroy();
            await Promise.allSettled(ends);
            throw error;
          } finally {
            source.unpipe(res);
          }
        }
      } catch {
        clearUpstreamTimer();
        if (clientAborted) {
          // 客户端自己先断开：保留取消语义，不再往已断开的连接写错误响应。
          if (!res.destroyed) res.destroy();
        } else if (!res.headersSent && !res.destroyed) {
          if (upstreamTimedOut) reply(504, 'UPSTREAM_TIMEOUT');
          else reply(502, 'CONTROL_PLANE_UNREACHABLE');
        } else res.destroy();
      } finally {
        clearUpstreamTimer();
        res.off('close', onClose);
      }
    },
  }), 'ec-platform-workbench control proxy')
}

export * from './knowledge-seeds.js';
export * from './model-route-sync.js';
export * from './model-route-host.js';
