// W03 isolated whole-WorkbenchPage fixture. No production services or dependency changes.
//
// The server copies packages/platform-workbench/src into a fresh temp directory, hashes that exact
// copy, bundles the REAL WorkbenchPage against it, and serves a synthetic control plane on an
// ephemeral 127.0.0.1 port. The browser never touches the live DSH host: the host faces
// (SessionProvider, retain/release, navigation gate, session catalog) are injected in entry.tsx.
//
// Every request is appended to requests.jsonl with its status, so the browser driver can compare
// URL, sessionStorage, page content and the request record per navigation step.
import { createRequire } from 'node:module';
import { createServer } from 'node:http';
import { cpSync, readFileSync, writeFileSync, readdirSync } from 'node:fs';
import { cleanupTempDir, createTempDir } from '../../../scripts/lib/test-temp-dir.mjs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';

const pkg = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const repo = resolve(pkg, '../..');
const require = createRequire(join(pkg, 'package.json'));
const { build } = require('esbuild');
const temp = createTempDir('audit-browser-w03-');
// exit 钩子要趁 temp 创建后立刻注册：后面 bundling 等早期步骤抛错时也要清理。
process.on('exit', () => cleanupTempDir(temp));
cpSync(join(pkg, 'src'), join(temp, 'src'), { recursive: true });
const hashes = {};
function hashTree(dir, prefix = '') {
  for (const item of readdirSync(dir, { withFileTypes: true })) {
    const relative = prefix + item.name;
    if (item.isDirectory()) hashTree(join(dir, item.name), relative + '/');
    else hashes[relative] = createHash('sha256').update(readFileSync(join(dir, item.name))).digest('hex');
  }
}
hashTree(join(temp, 'src'));
writeFileSync(join(temp, 'source-hashes.json'), JSON.stringify(hashes, null, 2));
const dom = join(repo, 'upstream/deepseek-harness-git/node_modules/.pnpm/react-dom@18.3.1_react@18.3.1/node_modules/react-dom/client.js').replaceAll('\\', '/');
// The synthetic host: a retained-reference stand-in, a session catalog with exactly the bound
// session, and a conversation slot that never streams. Session creation throws, so any accidental
// auto-binding shows up as a hard failure instead of a fabricated success.
const entry = `
import React from 'react';
import { createRoot } from '${dom}';
import { WorkbenchPage } from './src/client/WorkbenchPage.tsx';
import { createRouteStore } from './src/client/route-store.ts';
import { WORKBENCH_CSS } from './src/client/styles.ts';
const style = document.createElement('style'); style.textContent = WORKBENCH_CSS; document.head.append(style);
const route = createRouteStore();
let controller = new AbortController();
const snapshot = {ids: ['synthetic-session'], byId: {'synthetic-session': {id:'synthetic-session',displayTitle:'Synthetic history',blank:false,running:false,updatedAt:0}}};
window.__w03Host = {sessionCreations: 0, retains: 0, releases: 0};
const props = {
  SessionProvider: ({session, children}) => <section aria-label={'Synthetic SessionProvider '+session.id}>{children}</section>,
  retainSession: id => { window.__w03Host.retains += 1; if(id !== 'synthetic-session') throw new Error('SESSION_NOT_FOUND'); return {id, ready: Promise.resolve(), release(){ window.__w03Host.releases += 1; }}; },
  releaseSession: () => { window.__w03Host.releases += 1; },
  beginNavigation: () => { controller.abort(); controller = new AbortController(); return controller.signal; },
  watchWorkSession: () => {}, submissionObserverCount: () => 0,
  createSession: async () => { window.__w03Host.sessionCreations += 1; throw new Error('UNEXPECTED_SESSION_CREATION'); },
  renderSlot: () => <p>HOST SUBSTITUTE: no native conversation stream</p>,
  sessionList: {getSnapshot: () => snapshot, subscribe: () => () => {}},
  refreshSessionList: async () => {}, route, platformSelected: Promise.resolve(),
  publishConversationApplication: () => {}
};
createRoot(document.getElementById('root')).render(<WorkbenchPage {...props}/>);
`;
writeFileSync(join(temp, 'entry.tsx'), entry);
// Preserve the upstream implementation; avoid importing its host-factory lib as ESM.
const snapshotSource = join(repo, 'upstream/deepseek-harness-git/packages/client/ui-conversation/src/client/contract/snapshot.ts');
const snapshotCopy = join(temp, 'upstream-conversation-snapshot.ts');
cpSync(snapshotSource, snapshotCopy);
writeFileSync(join(temp, 'upstream-snapshot-sha256.txt'), createHash('sha256').update(readFileSync(snapshotCopy)).digest('hex'));
const bundle = await build({
  entryPoints: [join(temp, 'entry.tsx')], bundle: true, write: false,
  platform: 'browser', format: 'iife', jsx: 'automatic',
  plugins: [{name: 'readonly-local-dependencies', setup(b) {
    b.onResolve({filter: /^@deepseek-ai\/dsh-client-ui-conversation(?:\/client)?$/}, () => ({path: snapshotCopy}));
    b.onResolve({filter: /^(react(?:\/.*)?|@deepseek-ai\/.*)$/}, args => ({path: require.resolve(args.path)}));
  }}],
});
writeFileSync(join(temp, 'app.js'), bundle.outputFiles[0].contents);
writeFileSync(join(temp, 'bundle-sha256.txt'), createHash('sha256').update(bundle.outputFiles[0].contents).digest('hex'));

// ── synthetic control plane ──────────────────────────────────────────────────────────────────
const empty = {items: [], total: 0, nextCursor: null};
const pageOf = (items = []) => ({items, total: items.length, nextCursor: null});
const CASES = ['domain', 'unbound', 'forbidden', 'missing', 'archived', 'network', 'valid'];
const AT = '2026-11-27T10:00:00.000Z';
const works = CASES.map(id => ({
  workId: id, title: 'Synthetic ' + id, state: id === 'archived' ? 'ARCHIVED' : 'ACTIVE',
  projectId: 'synthetic-project', appId: 'synthetic-app', appVersion: '1', updatedAt: AT,
}));
function context(id) {
  const bound = !['domain', 'unbound'].includes(id);
  const sessionId = id === 'unbound' ? null : 'synthetic-session';
  return {
    work: {workId:id,title:'Synthetic '+id,state:id === 'archived' ? 'ARCHIVED':'ACTIVE',projectId:'synthetic-project',appId:'synthetic-app'},
    project: {projectId:'synthetic-project',name:'Synthetic project'}, workspace:null,
    app: {appId:'synthetic-app',appVersion:'1',displayName:'Synthetic application',releaseDigest:'synthetic-digest'},
    binding: bound ? {bindingId:'synthetic-binding',workId:id,domainId:'synthetic-domain',sessionId:'synthetic-session',releaseDigest:'synthetic-digest',relation:'primary',revision:1,createdBy:'fixture',createdAt:AT} : null,
    domain: bound ? {domainId:'synthetic-domain',owner:'fixture',kind:'local',state:'HEALTHY',revision:1} : null,
    sessionId,
  };
}
const catalogDetail = {
  app: {
    appId: 'synthetic-app', appVersion: '1', state: 'ACTIVE',
    descriptor: {displayName: 'Synthetic application', description: 'Synthetic fixture application', listingTypes: [], resultViews: []},
    requiredCapabilities: [], runtimeBundleDigest: 'synthetic-runtime', planDigest: 'synthetic-plan', releaseDigest: 'synthetic-digest',
  },
  catalog: {appId: 'synthetic-app', appVersion: '1', releaseDigest: 'synthetic-digest', revision: 1, updatedBy: 'fixture', updatedAt: AT},
};
const draft = id => ({workId: id, text: '', revision: 0, updatedAt: AT});
const opsPanel = {
  generatedAt: AT,
  metrics: {startedAt: AT, counters: {}, gauges: {}, histograms: {}},
  status: {executor: 'synthetic-fixture'},
  storage: null,
  quotas: null,
  doctor: null,
  doctorNote: 'synthetic fixture: no doctor probe',
  slo: {targets: null, note: 'synthetic fixture: no SLO targets'},
};
const bootstrap = {
  projects: [{projectId: 'synthetic-project', name: 'Synthetic project'}],
  apps: [{appId: 'synthetic-app', appVersion: '1', displayName: 'Synthetic application', state: 'ACTIVE', releaseDigest: 'synthetic-digest'}],
  works: empty, runs: empty, todos: [], pending: [],
  models: {catalog: null, preference: {selectionId: null, updatedAt: null, state: 'none'}},
};

function contextFor(id) {
  if (id === 'network') return {destroy: true};
  if (id === 'forbidden') return {status: 403, body: {code: 'FORBIDDEN', detail: 'synthetic refusal: work belongs to another project'}};
  if (id === 'missing') return {status: 404, body: {code: 'WORK_NOT_FOUND', detail: 'synthetic: work no longer visible'}};
  if (!CASES.includes(id)) return {status: 404, body: {code: 'UNKNOWN_FIXTURE', detail: id}};
  return {body: context(id)};
}

let seq = 0;
function record(req, status, extra = {}) {
  seq += 1;
  const entry = {seq, method: req.method, path: new URL(req.url, 'http://127.0.0.1').pathname, query: new URL(req.url, 'http://127.0.0.1').search, status, ...extra};
  const line = JSON.stringify(entry) + '\n';
  writeFileSync(join(temp, 'requests.jsonl'), line, {flag: 'a'});
  return entry;
}

const server = createServer((req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');
  const path = url.pathname;
  const json = (value, status = 200) => {
    record(req, status);
    res.writeHead(status, {'content-type': 'application/json', 'cache-control': 'no-store'});
    res.end(JSON.stringify(value));
  };
  const text = (value, status = 200, type = 'text/plain; charset=utf-8') => {
    record(req, status);
    res.writeHead(status, {'content-type': type, 'cache-control': 'no-store'});
    res.end(value);
  };
  if (path === '/favicon.ico') { record(req, 204); res.writeHead(204); res.end(); return; }
  if (path === '/app.js') { record(req, 200); res.setHeader('content-type', 'text/javascript'); res.setHeader('cache-control', 'no-store'); res.end(bundle.outputFiles[0].contents); return; }
  if (path === '/') {
    record(req, 200);
    const nav = '<aside id="fixture-nav" data-fixture="w03" data-host="synthetic" style="padding:12px;background:#fff3ca;color:#111">W03 fixture — real WorkbenchPage; synthetic host only. ' +
      CASES.map(id => '<a style="margin:8px" href="#/work/' + id + '">Hash ' + id + '</a>').join('') +
      '<a style="margin:8px" href="#/sessions">Hash sessions</a><a style="margin:8px" href="#/works">Hash works</a>' +
      '<span id="host-counters"></span></aside>';
    res.setHeader('content-type', 'text/html; charset=utf-8');
    res.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; font-src 'self'");
    res.end('<!doctype html><html><head><meta charset="utf-8"><title>W03 isolated WorkbenchPage</title></head><body style="margin:0">' + nav + '<div id="root"></div><script src="/app.js"></script></body></html>');
    return;
  }
  if (!path.startsWith('/platform-workbench/api/')) return text('Not found', 404);
  if (req.method !== 'GET') return json({code: 'UNEXPECTED_MUTATION', detail: `${req.method} ${path}`}, 405);
  const api = path.slice('/platform-workbench'.length);

  if (api === '/api/workbench') return json(bootstrap);
  if (api === '/api/works') return json(pageOf());
  if (api === '/api/works/query') return json({items: [], nextCursor: null});
  if (api === '/api/evaluations') return json({items: []});
  if (api === '/api/preferences') return json({items: []});
  if (api === '/api/models') return json({catalog: null, preference: {selectionId: null, updatedAt: null, state: 'none'}});
  if (api === '/api/ops/panel') return json(opsPanel);
  if (api === '/api/domains') return json({items: []});
  if (api === '/api/audit/export') return text('', 200, 'application/x-ndjson');
  if (api.startsWith('/api/catalog/')) {
    const appId = decodeURIComponent(api.slice('/api/catalog/'.length));
    if (appId !== 'synthetic-app') return json({code: 'CATALOG_NOT_FOUND'}, 404);
    return json(catalogDetail);
  }
  let match = api.match(/^\/api\/works\/([^/]+)\/context$/);
  if (match) {
    const result = contextFor(decodeURIComponent(match[1]));
    if (result.destroy) {
      record(req, 'destroyed');
      req.socket.destroy();
      return;
    }
    return json(result.body, result.status ?? 200);
  }
  match = api.match(/^\/api\/works\/([^/]+)\/draft$/);
  if (match) return json(draft(decodeURIComponent(match[1])));
  if (/^\/api\/works\/[^/]+\/(runs|input-baselines|delivery-packages|submissions)$/.test(api)) return json(pageOf());
  if (/^\/api\/runs\/[^/]+\/(artifacts|findings|reviews|interactions|inputs|events|events\/stream)$/.test(api)) return json({items: [], total: 0, nextCursor: null});
  if (/^\/api\/runs\/[^/]+$/.test(api)) return json({result: null});
  return json({code: 'UNIMPLEMENTED_FIXTURE_ENDPOINT', detail: path}, 501);
});
server.listen(0, '127.0.0.1', () => {
  const metadata = {
    temp,
    url: 'http://127.0.0.1:' + server.address().port + '/',
    pid: process.pid,
    node: process.version,
    scope: 'Unmodified WorkbenchPage + WorkbenchApi, synthetic HTTP and host injection',
    cases: CASES,
  };
  writeFileSync(join(temp, 'server.json'), JSON.stringify(metadata, null, 2));
  console.log(JSON.stringify(metadata));
});
setTimeout(() => server.close(), 45 * 60 * 1000).unref();
// server.close 完成（45 分钟自关路径）时兜底再清一次（幂等；exit 钩子已在创建 temp 后注册）。
// 驱动 stopFixtureServer 的 child.kill() 在 Windows 上是 TerminateProcess，不会触发这里的钩子，
// 由驱动保证先读完 evidence 再杀进程。
server.on('close', () => cleanupTempDir(temp));
