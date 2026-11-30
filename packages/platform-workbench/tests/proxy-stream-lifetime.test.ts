import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer, get, type IncomingMessage, type ServerResponse, type Server } from 'node:http'
import { once } from 'node:events'
import { apply } from '../src/index.js'

async function listen(server: Server): Promise<string> {
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  return `http://127.0.0.1:${address.port}`
}
async function close(server: Server) {
  server.closeAllConnections()
  await new Promise<void>((resolve) => server.close(() => resolve()))
}

test('proxy owns cancellation through full transfer and releases its listeners', { timeout: 15000 }, async (t) => {
  for (const mode of ['normal', 'disconnect', 'upstream-error', 'empty'] as const) await t.test(mode, async () => {
    let upstreamClosed!: () => void
    const closed = new Promise<void>((resolve) => { upstreamClosed = resolve })
    let completeUpstream = () => {}
    let baseline: Map<string, Function[]> = new Map()
    const upstream = createServer((_req, res) => {
      res.on('close', upstreamClosed)
      if (mode === 'empty') { res.writeHead(204); res.end(); return }
      res.writeHead(200, { 'content-type': 'text/plain' })
      res.write('first\n')
      completeUpstream = () => {
        if (mode === 'upstream-error') res.destroy(new Error('synthetic upstream fault'))
        else if (mode === 'normal') res.end('last\n')
      }
    })
    const oldEnv = process.env.PLATFORM_WORKBENCH_CONTROL_URL
    const originalFetch = globalThis.fetch
    let abortSignal: AbortSignal | undefined
    let handler!: (req: IncomingMessage, res: ServerResponse) => Promise<void>
    let done!: () => void
    const settled = new Promise<void>((resolve) => { done = resolve })
    let response: ServerResponse | undefined
    let finished = false
    const proxy = createServer((req, res) => {
      response = res
      baseline = new Map(['close', 'error', 'end', 'finish'].map((event) => [event, res.listeners(event)]))
      void handler(req, res).finally(() => { finished = true; done() })
    })
    try {
      process.env.PLATFORM_WORKBENCH_CONTROL_URL = await listen(upstream)
      globalThis.fetch = (input, init) => { abortSignal = init?.signal ?? undefined; return originalFetch(input, init) }
      apply({ effect(fn: () => void) { fn() }, webServer: { register(route: { handler: typeof handler }) { handler = route.handler } } } as never)
      const base = await listen(proxy)
      let body = ''
      await new Promise<void>((resolve, reject) => {
        const request = get(`${base}/platform-workbench/api/synthetic`, (res) => {
          res.on('data', (chunk: Buffer) => {
            if (!body) {
              assert.equal(finished, false, 'handler must still own a streaming response')
              completeUpstream()
            }
            body += chunk.toString()
            if (mode === 'disconnect') res.destroy()
          })
          res.on('end', resolve)
          res.on('close', resolve)
          res.on('error', mode === 'upstream-error' || mode === 'disconnect' ? () => resolve() : reject)
        })
        request.on('error', reject)
      })
      await settled
      await closed
      assert.ok(response)
      assert.equal(response.listeners('close').some((listener) => listener.name === 'onClose'), false)
      for (const event of ['close', 'error', 'end', 'finish']) {
        assert.deepEqual(response.listeners(event).filter((fn) => !baseline.get(event)?.includes(fn)), [], `${event} owned listeners cleaned`)
      }
      assert.equal(abortSignal?.aborted, mode === 'disconnect' || mode === 'upstream-error')
      if (mode === 'normal') assert.equal(body, 'first\nlast\n')
      if (mode === 'empty') assert.equal(body, '')
    } finally {
      globalThis.fetch = originalFetch
      if (oldEnv === undefined) delete process.env.PLATFORM_WORKBENCH_CONTROL_URL
      else process.env.PLATFORM_WORKBENCH_CONTROL_URL = oldEnv
      await close(proxy)
      await close(upstream)
    }
  })
})
