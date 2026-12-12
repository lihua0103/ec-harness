/** OPS-01 / SM-05：跨服务追踪 ID 贯通——控制面出站调用把当前请求的 correlationId 放进
 *  `x-correlation-id` 请求头，知识服务在同一 ID 下处理后原样回带；无上下文时不发该头。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { HttpKnowledgeAccess } from '@ec-clinical/platform-knowledge/access';
import { currentCorrelation, runWithCorrelation } from '../src/observability.js';

const startStub = async (seen: Array<string | undefined>): Promise<{ server: Server; url: string }> => {
  const server = createServer((request, response) => {
    const header = request.headers['x-correlation-id'];
    seen.push(typeof header === 'string' ? header : undefined);
    request.resume();
    request.on('end', () => {
      response.statusCode = 200;
      response.setHeader('content-type', 'application/json');
      if (typeof header === 'string') response.setHeader('x-correlation-id', header);
      response.end(JSON.stringify({ ok: true, result: [] }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return { server, url: `http://127.0.0.1:${port}` };
};

test('OPS-01：请求上下文里的 correlationId 随出站调用传到知识服务', async () => {
  const seen: Array<string | undefined> = [];
  const { server, url } = await startStub(seen);
  try {
    const access = new HttpKnowledgeAccess(url, {
      correlationId: () => currentCorrelation()?.correlationId,
    });
    await runWithCorrelation({ requestId: 'req-1', correlationId: 'trace-ops01' }, () => access.runCitationFacts('run-1'));
    await access.runCitationFacts('run-2');
    assert.deepEqual(seen, ['trace-ops01', undefined], '有上下文带 ID，无上下文不带（不编造）');
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
  }
});
