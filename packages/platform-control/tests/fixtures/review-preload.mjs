// 仅供 hosted 委托联测。模拟身份发现和签发器，密钥留在隔离的测试父进程中。
import { isMainThread } from 'node:worker_threads';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';

if (isMainThread) {
  const origin = process.env.SYNTHETIC_KNOWLEDGE_ORIGIN;
  if (!process.send || !/^http:\/\/127\.0\.0\.1:\d+$/.test(origin)) throw new Error('isolated test only');
  const require = createRequire(process.argv[1]);
  const access = require.resolve('@ec-clinical/platform-knowledge/access');
  const { installKnowledgeReviewDelegation } = await import(pathToFileURL(access).href);
  const request = globalThis.fetch;
  globalThis.fetch = async (input, options) => {
    const url = new URL(input);
    if (url.origin === 'https://idp.test.invalid') return Response.json({
      issuer: 'synthetic', keys: [{ keyId: 'login', publicKey: process.env.SYNTHETIC_IDP_PUBLIC_KEY }],
    });
    if (url.origin === 'https://revocation.test.invalid') return Response.json({ revoked: [] });
    if (url.origin !== origin) throw new Error('unexpected destination');
    return request(input, options);
  };
  if (process.env.SYNTHETIC_DELEGATION === 'enabled') installKnowledgeReviewDelegation({
    origin, audience: 'knowledge', keyId: 'ephemeral', subjectService: 'gateway',
    sign(input, scope) {
      const id = randomUUID();
      return new Promise((resolve, reject) => {
        const receive = reply => {
          if (reply.id !== id) return;
          process.off('message', receive);
          clearTimeout(timer);
          if (reply.credential) resolve(reply.credential);
          else reject(new Error('unapproved request'));
        };
        const timer = setTimeout(() => {
          process.off('message', receive);
          reject(new Error('issuer unavailable'));
        }, 5000);
        process.on('message', receive);
        process.send({ id, input, scope });
      });
    },
  });
}
