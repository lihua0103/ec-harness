// ENT-07 演练的 SIEM 回环收集器：本机 127.0.0.1 随机空闲端口起一个 node:http 服务，
// 只收 POST 请求体（SIEM HTTP 出口一行一投递），全部正文按到达顺序留存在内存并在 close 前
// 可落盘。只监听回环地址、不对外；端口由 OS 分配（listen 0）。
import http from 'node:http'

// 契约：startCollector() → { port, url, lines, writeLinesTo, close }。url 形如
// http://127.0.0.1:<port>/siem，可直接作为连接器 approvedTargets 与导出 target 字面量。
export function startCollector() {
  const lines = []
  const server = http.createServer((req, res) => {
    const chunks = []
    req.on('data', (chunk) => chunks.push(chunk))
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8')
      if (req.method === 'POST' && body.length > 0) {
        for (const line of body.split('\n')) {
          if (line.trim().length > 0) lines.push(line)
        }
      }
      res.statusCode = 200
      res.end()
    })
    req.on('error', () => {
      // 客户端中断由 SIEM 出口侧超时兜底，收集器继续服务后续请求
      res.destroy()
    })
  })
  return new Promise((resolvePromise, rejectPromise) => {
    server.once('error', rejectPromise)
    // 只绑回环：端口由 OS 分配，避免碰其他演练占用的固定端口。
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address()
      resolvePromise({
        port,
        url: `http://127.0.0.1:${port}/siem`,
        lines,
        close: () => new Promise((closeResolve) => server.close(() => closeResolve())),
      })
    })
  })
}
