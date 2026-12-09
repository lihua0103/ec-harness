import { DeepSeekHarness } from '@deepseek-ai/dsh-sdk-client';

const t0 = Date.now();
const log = (...a) => console.log(`[+${((Date.now()-t0)/1000).toFixed(1)}s]`, ...a);
try {
  log('constructing harness');
  const h = new DeepSeekHarness({
    profile: 'worker',
    dshHome: 'D:\\project\\company\\ec-clinical-dsh\\.runtime\\worker-home',
    cwd: 'D:\\project\\company\\ec-clinical-dsh\\.runtime\\platform-live\\probe-cwd',
    patches: ['D:\\project\\company\\ec-clinical-dsh\\.runtime\\platform-live\\model-route.patch.yml'],
    provider: 'zai-coding-cn',
    model: 'glm-5.3-flash',
    initializeTimeoutMs: 240000,
  });
  log('constructed; running prompt');
  const r = await h.run('只回复 OK，不调用工具。', {
    onNotification: (n) => log('notif', JSON.stringify(n).slice(0, 160)),
  });
  log('DONE finishReason=', r.finishReason, 'sessionId=', r.sessionId);
  log('finalResponse=', (r.finalResponse || '').slice(0, 200));
  await h.close();
  log('closed');
} catch (e) {
  log('ERROR', e?.code, e?.message);
  log('stack', String(e?.stack).slice(0, 600));
}
