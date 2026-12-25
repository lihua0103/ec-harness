import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer, request as httpRequest, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import {
  ALLOWED_METHODS,
  CONTROL_PREFIX,
  apply,
  forwardedHeaders,
  forwardedResponseHeaders,
  safeProxiedPath,
  upstreamUrl,
  modelAuthorizationUrl,
  writeOriginAllowed,
} from '../src/index.js';

test('model route authorization pre-check targets the control root, not the proxy prefix', () => {
  const configured = new URL('https://control.internal:8443');
  const url = modelAuthorizationUrl(configured);
  assert.equal(url.origin, 'https://control.internal:8443');
  assert.equal(url.pathname, '/api/models/authorization');
  assert.equal(url.pathname.startsWith(CONTROL_PREFIX), false);
});

test('the proxy maps the platform prefix onto the configured control origin only', () => {
  const configured = new URL('https://control.internal:8443');
  const mapped = upstreamUrl(configured, '/platform-workbench/api/works/w1/context', '?sessionId=s1');
  assert.equal(mapped.origin, 'https://control.internal:8443');
  assert.equal(mapped.pathname, '/api/works/w1/context');
  assert.equal(mapped.search, '?sessionId=s1');
});

test('the proxy never lets a path escape the configured origin', () => {
  const configured = new URL('https://control.internal:8443');
  // An absolute-path remains on the configured origin; protocol-relative segments cannot redirect it.
  const mapped = upstreamUrl(configured, '/platform-workbench//evil.example/x', '');
  assert.equal(mapped.origin, 'https://control.internal:8443');
});

test('only caller credentials and content headers are forwarded upstream', () => {
  const headers = forwardedHeaders(new Headers({
    authorization: 'Bearer token',
    cookie: 'a=b',
    accept: 'application/json',
    'x-forwarded-host': 'spoofed',
    'x-evil': '1',
  }));
  assert.equal(headers.get('authorization'), 'Bearer token');
  assert.equal(headers.get('cookie'), 'a=b');
  assert.equal(headers.get('x-forwarded-host'), null);
  assert.equal(headers.get('x-evil'), null);
});

test('a sealed-artifact download keeps its filename and type, but no control-plane internals', () => {
  const headers = forwardedResponseHeaders(new Headers({
    'content-type': 'text/csv',
    'content-disposition': 'attachment; filename="listing.csv"',
    'content-length': '12',
    'set-cookie': 'secret=1',
    'x-control-internal': 'seal-root',
  }));
  assert.equal(headers.get('content-type'), 'text/csv');
  assert.match(headers.get('content-disposition') ?? '', /listing\.csv/);
  assert.equal(headers.get('content-length'), '12');
  assert.equal(headers.get('set-cookie'), null);
  assert.equal(headers.get('x-control-internal'), null);
  assert.equal(headers.get('x-content-type-options'), 'nosniff');
});

test('the control prefix is a fixed, non-colliding path', () => {
  assert.equal(CONTROL_PREFIX, '/platform-workbench');
  assert.equal(CONTROL_PREFIX.startsWith('/api'), false);
});

test('the workbench operations the page needs are forwarded, nothing else', () => {
  assert.deepEqual([...ALLOWED_METHODS], ['GET', 'HEAD', 'POST', 'PUT']);
  assert.equal(ALLOWED_METHODS.includes('DELETE' as never), false);
});

test('a proxied path cannot climb out of the control route space', () => {
  assert.equal(safeProxiedPath('/platform-workbench/api/works/w1/draft'), true);
  assert.equal(safeProxiedPath('/platform-workbench/../admin'), false);
  assert.equal(safeProxiedPath('/platform-workbench/%2e%2e/admin'), false);
  assert.equal(safeProxiedPath('/platform-workbench/api/..%2fsecret'), false);
  assert.equal(safeProxiedPath('/platform-workbench/api\\secret'), false);
});

test('a browser write is accepted only from this origin', () => {
  const same = writeOriginAllowed({ headers: new Headers({ origin: 'http://127.0.0.1:3095', host: '127.0.0.1:3095' }) });
  assert.equal(same, true);
  const foreign = writeOriginAllowed({ headers: new Headers({ origin: 'https://evil.example', host: '127.0.0.1:3095' }) });
  assert.equal(foreign, false);
  const crossSite = writeOriginAllowed({ headers: new Headers({ 'sec-fetch-site': 'cross-site', host: '127.0.0.1:3095' }) });
  assert.equal(crossSite, false);
  // A CLI probe or same-origin GET has no Origin header; it is not a cross-site browser write.
  assert.equal(writeOriginAllowed({ headers: new Headers({ host: '127.0.0.1:3095' }) }), true);
  assert.equal(writeOriginAllowed({ headers: new Headers({ origin: 'not a url', host: '127.0.0.1:3095' }) }), false);
});

type ProxyHandler = (req: IncomingMessage, res: ServerResponse) => Promise<void>;

/** Register the real proxy through a stand-in Cordis context and capture its prefix handler. */
function proxyHandler(): ProxyHandler {
  let registered: ProxyHandler | undefined;
  const ctx = {
    effect: (fn: () => unknown): unknown => fn(),
    webServer: {
      register: (route: { handler: ProxyHandler }): (() => void) => {
        registered = route.handler;
        return () => {};
      },
    },
  };
  apply(ctx as never);
  assert.ok(registered, 'the host proxy registers its prefix route');
  return registered;
}

function listen(server: Server): Promise<number> {
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      assert.ok(address && typeof address === 'object');
      resolve(address.port);
    });
  });
}

function close(server: Server): Promise<void> {
  return new Promise((resolve) => server.close(() => resolve()));
}

function call(
  port: number,
  method: string,
  path: string,
  options: { origin?: string; authorization?: string; body?: string } = {},
): Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: string }> {
  return new Promise((resolve, reject) => {
    const headers: Record<string, string> = { connection: 'close' };
    if (options.origin) headers.origin = options.origin;
    if (options.authorization) headers.authorization = options.authorization;
    if (options.body !== undefined) headers['content-type'] = 'application/json';
    const req = httpRequest({ host: '127.0.0.1', port, path, method, headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    req.setTimeout(5000, () => req.destroy(new Error('PROXY_TEST_TIMEOUT')));
    req.end(options.body);
  });
}

test('a collaboration PATCH reaches the control plane only on the exact Work detail path', async () => {
  const savedTarget = process.env.PLATFORM_WORKBENCH_CONTROL_URL;
  const upstreamSeen: { method: string; url: string; authorization?: string; body: string }[] = [];
  const upstream = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      upstreamSeen.push({
        method: req.method ?? '',
        url: req.url ?? '',
        ...(req.headers.authorization ? { authorization: req.headers.authorization } : {}),
        body: Buffer.concat(chunks).toString('utf8'),
      });
      const text = JSON.stringify({ ok: true, method: req.method, url: req.url });
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'content-length': String(Buffer.byteLength(text)) });
      res.end(text);
    });
  });
  const upstreamPort = await listen(upstream);
  process.env.PLATFORM_WORKBENCH_CONTROL_URL = `http://127.0.0.1:${upstreamPort}`;
  const handler = proxyHandler();
  const host = createServer((req, res) => {
    void handler(req, res);
  });
  const hostPort = await listen(host);
  try {
    const origin = `http://127.0.0.1:${hostPort}`;
    const detailPath = '/platform-workbench/api/works/w1';

    // The one write the collaboration client actually sends: exact path, body and caller auth kept.
    const patched = await call(hostPort, 'PATCH', detailPath, { origin, authorization: 'Bearer caller-token', body: '{"title":"draft 2","version":3}' });
    assert.equal(patched.status, 200);
    assert.equal(patched.body, JSON.stringify({ ok: true, method: 'PATCH', url: '/api/works/w1' }));
    assert.deepEqual(upstreamSeen, [{
      method: 'PATCH',
      url: '/api/works/w1',
      authorization: 'Bearer caller-token',
      body: '{"title":"draft 2","version":3}',
    }]);

    // Any other PATCH stays refused and never reaches the control plane.
    const subPath = await call(hostPort, 'PATCH', '/platform-workbench/api/works/w1/members', { origin, body: '{}' });
    assert.equal(subPath.status, 405);
    const trailingSlash = await call(hostPort, 'PATCH', '/platform-workbench/api/works/w1/', { origin, body: '{}' });
    assert.equal(trailingSlash.status, 405);
    assert.equal(trailingSlash.headers.allow, 'GET, HEAD, POST, PUT');
    const emptyId = await call(hostPort, 'PATCH', '/platform-workbench/api/works/', { origin, body: '{}' });
    assert.equal(emptyId.status, 405);
    // The global method list is not widened; PATCH only appears in ALLOW on the detail path.
    const deleteOnDetail = await call(hostPort, 'DELETE', detailPath, { origin });
    assert.equal(deleteOnDetail.status, 405);
    assert.equal(deleteOnDetail.headers.allow, 'GET, HEAD, POST, PUT, PATCH');
    assert.equal(upstreamSeen.length, 1);

    // A cross-origin page cannot use the new PATCH entry to write.
    const crossOrigin = await call(hostPort, 'PATCH', detailPath, { origin: 'https://evil.example', body: '{}' });
    assert.equal(crossOrigin.status, 403);

    // An id that tries to escape or carry an encoded separator is refused before forwarding.
    for (const path of [
      '/platform-workbench/api/works/..%2fsecret',
      '/platform-workbench/api/works/%2e%2e',
      '/platform-workbench/api/works/..',
      '/platform-workbench/api/works/w1\\secret',
    ]) {
      const rejected = await call(hostPort, 'PATCH', path, { origin, body: '{}' });
      assert.ok(rejected.status === 400 || rejected.status === 405, `${path} → ${rejected.status}`);
    }
    assert.equal(upstreamSeen.length, 1);
  } finally {
    await close(host);
    await close(upstream);
    if (savedTarget === undefined) delete process.env.PLATFORM_WORKBENCH_CONTROL_URL;
    else process.env.PLATFORM_WORKBENCH_CONTROL_URL = savedTarget;
  }
});

test('an upstream that never answers maps to 504 UPSTREAM_TIMEOUT without retrying GET', async () => {
  const savedTarget = process.env.PLATFORM_WORKBENCH_CONTROL_URL;
  const savedTimeout = process.env.PLATFORM_WORKBENCH_UPSTREAM_TIMEOUT_MS;
  let upstreamHits = 0;
  const upstream = createServer((_req, _res) => { upstreamHits += 1; });
  const upstreamPort = await listen(upstream);
  process.env.PLATFORM_WORKBENCH_CONTROL_URL = `http://127.0.0.1:${upstreamPort}`;
  process.env.PLATFORM_WORKBENCH_UPSTREAM_TIMEOUT_MS = '120';
  const handler = proxyHandler();
  const host = createServer((req, res) => { void handler(req, res); });
  const hostPort = await listen(host);
  try {
    const response = await call(hostPort, 'GET', '/platform-workbench/api/slow');
    assert.equal(response.status, 504);
    assert.deepEqual(JSON.parse(response.body), { ok: false, code: 'UPSTREAM_TIMEOUT' });
    assert.equal(upstreamHits, 1, 'a timeout is reported after one attempt, without a GET retry');
  } finally {
    host.closeAllConnections();
    await close(host);
    upstream.closeAllConnections();
    await close(upstream);
    if (savedTarget === undefined) delete process.env.PLATFORM_WORKBENCH_CONTROL_URL;
    else process.env.PLATFORM_WORKBENCH_CONTROL_URL = savedTarget;
    if (savedTimeout === undefined) delete process.env.PLATFORM_WORKBENCH_UPSTREAM_TIMEOUT_MS;
    else process.env.PLATFORM_WORKBENCH_UPSTREAM_TIMEOUT_MS = savedTimeout;
  }
});

test('a client disconnect while waiting on upstream aborts upstream and writes no timeout response', async () => {
  const savedTarget = process.env.PLATFORM_WORKBENCH_CONTROL_URL;
  const savedTimeout = process.env.PLATFORM_WORKBENCH_UPSTREAM_TIMEOUT_MS;
  let markSeen!: () => void;
  const upstreamSeen = new Promise<void>((resolve) => { markSeen = resolve; });
  let markClosed!: () => void;
  const upstreamClosed = new Promise<void>((resolve) => { markClosed = resolve; });
  const upstream = createServer((_req, res) => {
    markSeen();
    res.on('close', () => { markClosed(); });
  });
  const upstreamPort = await listen(upstream);
  process.env.PLATFORM_WORKBENCH_CONTROL_URL = `http://127.0.0.1:${upstreamPort}`;
  process.env.PLATFORM_WORKBENCH_UPSTREAM_TIMEOUT_MS = '5000';
  const handler = proxyHandler();
  const host = createServer((req, res) => { void handler(req, res); });
  const hostPort = await listen(host);
  try {
    let status: number | undefined;
    const req = httpRequest({
      host: '127.0.0.1',
      port: hostPort,
      path: '/platform-workbench/api/slow',
      method: 'GET',
      headers: { connection: 'close' },
    });
    req.on('response', (res) => { status = res.statusCode ?? 0; res.resume(); });
    req.on('error', () => {});
    req.end();
    await upstreamSeen;
    req.destroy();
    const closedWithin = await Promise.race([
      upstreamClosed.then(() => true),
      new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 3000)),
    ]);
    assert.equal(closedWithin, true, 'upstream request is aborted when the client disconnects');
    assert.equal(status, undefined, 'no 502/504 is written to the disconnected client');
  } finally {
    host.closeAllConnections();
    await close(host);
    upstream.closeAllConnections();
    await close(upstream);
    if (savedTarget === undefined) delete process.env.PLATFORM_WORKBENCH_CONTROL_URL;
    else process.env.PLATFORM_WORKBENCH_CONTROL_URL = savedTarget;
    if (savedTimeout === undefined) delete process.env.PLATFORM_WORKBENCH_UPSTREAM_TIMEOUT_MS;
    else process.env.PLATFORM_WORKBENCH_UPSTREAM_TIMEOUT_MS = savedTimeout;
  }
});
